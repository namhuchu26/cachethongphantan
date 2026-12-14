// PAYMENT WORKER
//
// Hàng đợi "payments": lấy đơn, trừ tiền qua cổng thanh toán, ghi vé vào PostgreSQL trong
// một transaction. Chỉ ACK sau khi ghi xong → Worker chết giữa chừng thì RabbitMQ giao lại.
// Đơn bị giao lại không tạo vé trùng vì Worker kiểm tra trạng thái đơn (idempotent),
// bảng tickets có UNIQUE (showtime_id, seat_id), và lệnh trừ tiền có idempotency key.
//
// Hàng đợi "refunds" (F5): hủy vé là một SAGA – chuỗi bước cục bộ trên nhiều hệ thống:
//   (Booking Server) PAID → CANCELLING ─► (Worker) hoàn tiền ở cổng thanh toán
//   ─► hủy vé + đơn CANCELLED trong PostgreSQL ─► mở bán lại ghế trên Redis ─► báo realtime.
// Bước nào lỗi tạm thời thì thử lại; lỗi hẳn thì REFUND_FAILED chờ admin, ghế CHƯA mở bán.
//
// Hai dead-letter queue (S2): job thử mãi không được sẽ vào DLQ. Worker nghe DLQ để đánh
// dấu đơn thất bại (và hoàn tiền nếu đã lỡ trừ), thay vì để đơn nằm PENDING mãi mãi.
const amqp = require('amqplib');
const crypto = require('crypto');
const Redis = require('ioredis');
const { Pool } = require('pg');
const { Emitter } = require('@socket.io/redis-emitter');

const DLX = 'payments.dlx';
const MAX_RETRIES = 3;
const GATEWAY = process.env.GATEWAY_URL || 'http://localhost:4000';
const GATEWAY_TIMEOUT_MS = Number(process.env.GATEWAY_TIMEOUT_MS || 5000);

const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 5 });
const redis = new Redis(process.env.REDIS_URL);
const emitter = new Emitter(redis);   // phát sự kiện Socket.IO tới mọi Booking Server qua Redis
pool.on('error', (e) => log('[db]', e.message));
redis.on('error', (e) => log('[redis]', e.message));

// Đánh dấu đã bán: bỏ TTL, giá trị SOLD
redis.defineCommand('seatMarkSold', {
  lua: `for i, key in ipairs(KEYS) do redis.call('SET', key, 'SOLD') end return 1`,
});
// Nhả những ghế còn thuộc lượt giữ này; trả về vị trí các ghế đã nhả
redis.defineCommand('seatReleaseOwned', {
  lua: `local out = {}
        for i, key in ipairs(KEYS) do
          if redis.call('GET', key) == ARGV[1] then redis.call('DEL', key); table.insert(out, i) end
        end
        return out`,
});
// F5: mở bán lại ghế của vé đã hủy – chỉ xóa key đang là SOLD
redis.defineCommand('seatUnsell', {
  lua: `local out = {}
        for i, key in ipairs(KEYS) do
          if redis.call('GET', key) == 'SOLD' then redis.call('DEL', key); table.insert(out, i) end
        end
        return out`,
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const seatKeys = (showtimeId, seatIds) => seatIds.map((id) => `seat:${showtimeId}:${id}`);
const newCode = () => crypto.randomBytes(4).toString('hex').toUpperCase();
const log = (...a) => console.log(new Date().toISOString(), ...a);

class BusinessError extends Error {}

// ---------------- Cổng thanh toán (F7) ----------------
// Gọi bị timeout thì KHÔNG biết tiền đã bị trừ hay chưa (kết quả mơ hồ). Không được gửi
// lệnh mới với key khác (có thể trừ hai lần). Cách đúng: hỏi lại cổng theo idempotency key;
// cổng chưa thấy lệnh đó thì gửi lại CÙNG key (cổng đảm bảo không trừ hai lần).
async function gw(method, path, body) {
  const res = await fetch(`${GATEWAY}${path}`, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(GATEWAY_TIMEOUT_MS),
  });
  const data = await res.json().catch(() => null);
  return { status: res.status, data };
}

/** Gửi lệnh (charge/refund) an toàn với kết quả mơ hồ. Trả về bản ghi giao dịch của cổng. */
async function gatewayCommand(kind, key, body) {
  try {
    const r = await gw('POST', `/${kind}`, { idempotencyKey: key, ...body });
    if (r.status >= 500) throw new Error(`cổng thanh toán lỗi ${r.status}`);
    if (r.status >= 400) throw new BusinessError(r.data?.error || 'Cổng thanh toán từ chối yêu cầu');
    return r.data;
  } catch (err) {
    if (err instanceof BusinessError) throw err;
    log(`[gateway] ${kind} ${key}: ${err.name === 'TimeoutError' ? 'quá thời gian chờ' : err.message} → hỏi lại trạng thái`);
    let q;
    try {
      q = await gw('GET', `/${kind}/${encodeURIComponent(key)}`);
    } catch (e) {
      throw new Error(`không liên lạc được cổng thanh toán: ${e.message}`); // lỗi tạm thời → thử lại sau
    }
    if (q.status === 200) {
      log(`[gateway] ${kind} ${key}: cổng xác nhận đã xử lý (${q.data.status})`);
      return q.data;
    }
    throw new Error('cổng thanh toán chưa nhận được lệnh, sẽ gửi lại cùng idempotency key');
  }
}

async function lookupCharge(bookingId) {
  try {
    const q = await gw('GET', `/charges/${encodeURIComponent(`charge-${bookingId}`)}`);
    return q.status === 200 ? q.data : null;
  } catch { return null; }
}

/** Bù trừ: đã lỡ trừ tiền mà không giao được vé → hoàn tiền lại cho khách */
async function compensate(bookingId, amount) {
  const charge = await lookupCharge(bookingId);
  if (!charge || charge.status !== 'succeeded') return false;
  const r = await gatewayCommand('refunds', `comp-${bookingId}`, { chargeId: charge.id, amount });
  log(`[COMPENSATE] booking ${bookingId}: đã hoàn ${amount}đ (${r.status})`);
  return r.status === 'succeeded';
}

// ---------------- Thanh toán đơn mới ----------------
async function releaseHold(job) {
  const keys = seatKeys(job.showtimeId, job.seatIds);
  const idx = await redis.seatReleaseOwned(keys.length, ...keys, `${job.userId}:${job.holdToken}`);
  await redis.del(`hold:${job.holdToken}`, `hold:${job.holdToken}:seats`);
  const released = idx.map((i) => job.seatIds[i - 1]);
  if (released.length) {
    emitter.to(`showtime:${job.showtimeId}`).emit('seats_released',
      { showtimeId: job.showtimeId, seatIds: released, by: 'payment-worker' });
  }
}

async function markFailed(job, reason) {
  const { rows } = await pool.query(
    `UPDATE bookings SET status = 'FAILED', error = $2, updated_at = now()
      WHERE id = $1 AND status = 'PENDING' RETURNING total`, [job.bookingId, reason]);
  let finalReason = reason;
  if (rows[0]) {
    if (await compensate(job.bookingId, rows[0].total).catch(() => false)) {
      finalReason = `${reason} (đã hoàn tiền)`;
      await pool.query('UPDATE bookings SET error = $2 WHERE id = $1', [job.bookingId, finalReason]);
    }
  }
  await releaseHold(job);
  emitter.to(`user:${job.userId}`).emit('booking_result',
    { bookingId: job.bookingId, status: 'FAILED', error: finalReason });
  log(`[FAILED] booking ${job.bookingId}: ${finalReason}`);
}

async function processPayment(job) {
  const pre = await pool.query(
    `SELECT b.status, b.total, s.status AS showtime_status FROM bookings b
       JOIN showtimes s ON s.id = b.showtime_id WHERE b.id = $1`, [job.bookingId]);
  if (pre.rowCount === 0 || pre.rows[0].status !== 'PENDING') {
    log(`[SKIP] booking ${job.bookingId} đã xử lý trước đó (${pre.rows[0]?.status || 'không tồn tại'})`);
    return;
  }
  if (pre.rows[0].showtime_status !== 'scheduled') throw new BusinessError('Suất chiếu đã bị hủy');

  // Trừ tiền (idempotent theo bookingId: giao lại job cũng không trừ hai lần)
  const charge = await gatewayCommand('charges', `charge-${job.bookingId}`,
    { amount: pre.rows[0].total, reference: job.bookingId });
  if (charge.status !== 'succeeded') throw new BusinessError('Thẻ bị từ chối');
  await pool.query('UPDATE bookings SET payment_ref = $2 WHERE id = $1', [job.bookingId, charge.id]);

  const client = await pool.connect();
  const code = newCode();
  try {
    await client.query('BEGIN');
    const b = await client.query('SELECT status FROM bookings WHERE id = $1 FOR UPDATE', [job.bookingId]);
    if (b.rows[0].status !== 'PENDING') {           // Worker khác (hoặc lần giao trước) đã xử lý
      await client.query('ROLLBACK');
      return;
    }
    // UNIQUE (showtime_id, seat_id) WHERE VALID → nếu ghế đã có vé, câu lệnh này lỗi 23505
    await client.query(
      `INSERT INTO tickets (booking_id, showtime_id, seat_id, price)
       SELECT $1, $2, se.id, st.price + CASE WHEN se.type = 'vip' THEN st.vip_surcharge ELSE 0 END
         FROM seats se JOIN showtimes st ON st.id = $2
        WHERE se.id = ANY($3::int[])`, [job.bookingId, job.showtimeId, job.seatIds]);
    await client.query(
      `UPDATE bookings SET status = 'PAID', code = $2, paid_at = now(), updated_at = now() WHERE id = $1`,
      [job.bookingId, code]);
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    if (err.code === '23505') throw new BusinessError('Ghế đã được bán cho người khác (chặn bởi UNIQUE trong database)');
    throw err;
  } finally {
    client.release();
  }

  const keys = seatKeys(job.showtimeId, job.seatIds);
  await redis.seatMarkSold(keys.length, ...keys);
  await redis.del(`hold:${job.holdToken}`, `hold:${job.holdToken}:seats`);
  emitter.to(`showtime:${job.showtimeId}`).emit('seats_sold',
    { showtimeId: job.showtimeId, seatIds: job.seatIds, by: 'payment-worker' });
  emitter.to(`user:${job.userId}`).emit('booking_result', { bookingId: job.bookingId, status: 'PAID', code });
  log(`[PAID] booking ${job.bookingId} ghế ${job.seatIds.join(',')} mã ${code}`);
}

// ---------------- Hoàn tiền khi hủy vé (F5, Saga) ----------------
async function processRefund(job) {
  const { rows } = await pool.query(
    `SELECT b.id, b.status, b.total, b.user_id, b.showtime_id, b.payment_ref, rf.status AS refund_status
       FROM bookings b JOIN refunds rf ON rf.booking_id = b.id WHERE b.id = $1`, [job.bookingId]);
  const b = rows[0];
  if (!b || b.status !== 'CANCELLING') {
    log(`[SKIP] refund ${job.bookingId}: trạng thái ${b?.status || 'không tồn tại'}`);
    return;
  }
  // Bước 1: hoàn tiền ở cổng thanh toán (idempotent theo bookingId)
  const charge = b.payment_ref ? { id: b.payment_ref } : await lookupCharge(b.id);
  if (!charge) throw new BusinessError('Không tìm thấy giao dịch thanh toán gốc');
  const refund = await gatewayCommand('refunds', `refund-${b.id}`, { chargeId: charge.id, amount: b.total });
  if (refund.status !== 'succeeded') throw new BusinessError('Cổng thanh toán từ chối hoàn tiền');

  // Bước 2: hủy vé + đơn trong một transaction
  const client = await pool.connect();
  let seatIds = [];
  try {
    await client.query('BEGIN');
    const cur = await client.query('SELECT status FROM bookings WHERE id = $1 FOR UPDATE', [b.id]);
    if (cur.rows[0].status !== 'CANCELLING') { await client.query('ROLLBACK'); return; }
    seatIds = (await client.query(
      `UPDATE tickets SET status = 'CANCELLED' WHERE booking_id = $1 AND status = 'VALID' RETURNING seat_id`,
      [b.id])).rows.map((r) => r.seat_id);
    await client.query(
      `UPDATE refunds SET status = 'SUCCEEDED', gateway_ref = $2, error = NULL, updated_at = now() WHERE booking_id = $1`,
      [b.id, refund.id]);
    await client.query(
      `UPDATE bookings SET status = 'CANCELLED', cancelled_at = now(), updated_at = now() WHERE id = $1`, [b.id]);
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }

  // Bước 3: mở bán lại ghế (sau khi tiền đã hoàn xong) + báo mọi màn hình
  if (seatIds.length) {
    const keys = seatKeys(b.showtime_id, seatIds);
    await redis.seatUnsell(keys.length, ...keys);
    emitter.to(`showtime:${b.showtime_id}`).emit('seats_released',
      { showtimeId: b.showtime_id, seatIds, by: 'payment-worker', reason: 'cancelled' });
  }
  emitter.to(`user:${b.user_id}`).emit('booking_result', { bookingId: b.id, status: 'CANCELLED' });
  log(`[CANCELLED] booking ${b.id}: đã hoàn ${b.total}đ, mở bán lại ghế ${seatIds.join(',')}`);
}

async function markRefundFailed(job, reason) {
  await pool.query(
    `UPDATE refunds SET status = 'FAILED', error = $2, updated_at = now() WHERE booking_id = $1`, [job.bookingId, reason]);
  const { rows } = await pool.query(
    `UPDATE bookings SET status = 'REFUND_FAILED', updated_at = now()
      WHERE id = $1 AND status = 'CANCELLING' RETURNING user_id`, [job.bookingId]);
  if (rows[0]) emitter.to(`user:${rows[0].user_id}`).emit('booking_result', { bookingId: job.bookingId, status: 'REFUND_FAILED', error: reason });
  log(`[REFUND_FAILED] booking ${job.bookingId}: ${reason}`);
}

// ---------------- Kết nối + vòng consume dùng chung ----------------
async function connectWithRetry() {
  for (let i = 1; ; i++) {
    try {
      return await amqp.connect(process.env.AMQP_URL);
    } catch (err) {
      log(`[mq] chưa kết nối được (lần ${i}): ${err.message}`);
      await sleep(2000);
    }
  }
}

function consume(ch, queue, handle, onBusinessError) {
  return ch.consume(queue, async (msg) => {
    if (!msg) return;
    let job;
    try {
      job = JSON.parse(msg.content.toString());
    } catch {
      ch.nack(msg, false, false); // message hỏng → dead-letter
      return;
    }
    const retries = Number(msg.properties.headers?.['x-retries'] || 0);
    try {
      await handle(job);
      ch.ack(msg);                                   // CHỈ ack khi đã ghi xong
    } catch (err) {
      if (err instanceof BusinessError) {            // lỗi nghiệp vụ: không thử lại
        await onBusinessError(job, err.message).catch((e) => log(`[${queue}] xử lý lỗi thất bại:`, e.message));
        ch.ack(msg);
      } else if (retries < MAX_RETRIES) {            // lỗi tạm thời (DB/Redis/cổng chập chờn): thử lại
        log(`[RETRY ${retries + 1}/${MAX_RETRIES}] ${queue} ${job.bookingId}: ${err.message}`);
        await sleep(2000);
        ch.sendToQueue(queue, msg.content, {
          persistent: true, contentType: 'application/json', headers: { 'x-retries': retries + 1 },
        });
        ch.ack(msg);
      } else {                                       // thử mãi không được → dead-letter queue
        log(`[DEAD-LETTER] ${queue} ${job.bookingId}: ${err.message}`);
        ch.nack(msg, false, false);
      }
    }
  }, { noAck: false });
}

/** S2: nghe dead-letter queue – đơn đã thử hết số lần thì đánh dấu thất bại, không để treo */
function consumeDlq(ch, dlq, onDead) {
  return ch.consume(dlq, async (msg) => {
    if (!msg) return;
    try {
      const job = JSON.parse(msg.content.toString());
      await onDead(job);
      ch.ack(msg);
    } catch (err) {
      log(`[${dlq}] chưa xử lý được, để lại trong DLQ:`, err.message);
      await sleep(5000);
      ch.nack(msg, false, true);
    }
  }, { noAck: false });
}

async function main() {
  const conn = await connectWithRetry();
  conn.on('close', () => { log('[mq] mất kết nối, thoát để Docker khởi động lại'); process.exit(1); });
  const ch = await conn.createChannel();
  await ch.assertExchange(DLX, 'direct', { durable: true });
  for (const q of ['payments', 'refunds']) {
    await ch.assertQueue(`${q}.dlq`, { durable: true });
    await ch.bindQueue(`${q}.dlq`, DLX, `${q}.dlq`);
    await ch.assertQueue(q, { durable: true, deadLetterExchange: DLX, deadLetterRoutingKey: `${q}.dlq` });
  }
  await ch.prefetch(5); // mỗi lần nhận tối đa 5 job chưa ACK

  log('[worker] đang chờ job trên hàng đợi "payments" và "refunds"');
  await consume(ch, 'payments', processPayment, markFailed);
  await consume(ch, 'refunds', processRefund, markRefundFailed);
  await consumeDlq(ch, 'payments.dlq', (job) => markFailed(job, 'Lỗi hệ thống khi thanh toán, đã thử nhiều lần'));
  await consumeDlq(ch, 'refunds.dlq', (job) => markRefundFailed(job, 'Lỗi hệ thống khi hoàn tiền, đã thử nhiều lần'));

  const shutdown = async () => {
    log('[worker] dừng');
    await ch.close().catch(() => {});
    await conn.close().catch(() => {});
    process.exit(0);
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

main().catch((err) => { console.error(err); process.exit(1); });
