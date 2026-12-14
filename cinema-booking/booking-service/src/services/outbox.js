// HẠNG MỤC 1 – TRANSACTIONAL OUTBOX: đơn đã ghi vào PostgreSQL thì CHẮC CHẮN tới được Worker.
//
// Vấn đề "ghi kép" (dual write): tạo đơn = ghi PostgreSQL + gửi RabbitMQ – hai hệ thống, không có
// transaction nào bao trùm cả hai. Bản Booking chết đúng giữa hai bước thì đơn PENDING mãi mãi.
//
// Cách sửa:
//   1. Ghi đơn + dòng outbox trong CÙNG một transaction cục bộ → có đơn là có job (enqueue).
//   2. Commit xong gửi ngay (đường nhanh, publishNow) rồi đánh dấu published_at.
//   3. Mọi bản Booking chạy vòng RELAY 2 giây/lần: dòng chưa gửi và cũ hơn 5 giây → gửi thay.
//      SELECT … FOR UPDATE SKIP LOCKED: 3 bản cùng chạy relay nhưng không lấy trùng dòng.
//   4. Relay có thể gửi trùng (gửi xong rồi chết trước khi đánh dấu) → Worker đã idempotent
//      (bỏ qua đơn không còn PENDING). At-least-once + consumer idempotent = effectively-once.
//
// Lưới an toàn cuối cùng: đơn PENDING quá 10 phút (Worker chết lâu, lỗi chưa lường trước)
// → FAILED, nhả ghế, báo khách. Nhiều bản cùng quét không sao: UPDATE … RETURNING là nguyên tử,
// mỗi đơn chỉ một bản nhận được.
const { pool, tx } = require('../infra/db');
const { redis } = require('../infra/redis');
const { publish } = require('../infra/mq');
const config = require('../config');
const { seatKey, holdKey, holdSeatsKey, userHoldKey, PAYING_PREFIX } = require('./seatLock');
const realtime = require('../realtime/socket');
const metrics = require('../metrics');

const log = (...a) => console.log(`[${config.serverName}]`, ...a);

/** Ghi job vào outbox – PHẢI gọi bằng client của transaction đang ghi đơn. */
async function enqueue(client, queue, messageId, payload) {
  const { rows } = await client.query(
    'INSERT INTO outbox (queue, message_id, payload) VALUES ($1, $2, $3) RETURNING id',
    [queue, messageId, payload]);
  return { id: rows[0].id, queue, messageId, payload };
}

/** Đường nhanh: gửi ngay sau commit. Lỗi thì thôi – relay sẽ gửi lại, không báo lỗi cho khách. */
async function publishNow(entry) {
  try {
    await publish(entry.queue, entry.payload, entry.messageId);
    await pool.query(
      `UPDATE outbox SET published_at = now(), published_by = $2, attempts = attempts + 1
        WHERE id = $1 AND published_at IS NULL`, [entry.id, config.serverName]);
    return true;
  } catch (err) {
    log(`[outbox] chưa gửi được job ${entry.queue}/${entry.messageId} (${err.message}) – relay sẽ gửi lại`);
    return false;
  }
}

/** Một vòng relay: gửi các dòng bị bỏ quên. Trả về số dòng đã gửi. */
async function relayOnce() {
  return tx(async (c) => {
    const { rows } = await c.query(
      `SELECT id, queue, message_id, payload FROM outbox
        WHERE published_at IS NULL AND created_at < now() - make_interval(secs => $1)
        ORDER BY id LIMIT 50 FOR UPDATE SKIP LOCKED`, [config.outboxMinAgeSeconds]);
    const sent = [];
    for (const r of rows) {
      try {
        await publish(r.queue, r.payload, r.message_id);
        sent.push(r.id);
      } catch (err) {
        log(`[relay] gửi ${r.queue}/${r.message_id} lỗi: ${err.message}`);
        break; // RabbitMQ đang lỗi – để vòng sau
      }
    }
    if (sent.length) {
      await c.query(
        `UPDATE outbox SET published_at = now(), published_by = $2, attempts = attempts + 1 WHERE id = ANY($1)`,
        [sent, `${config.serverName} (relay)`]);
      await redis.incrby('stats:outbox_relayed', sent.length).catch(() => {});
      metrics.outboxRelayed.inc(sent.length);
      log(`[relay] đã gửi thay ${sent.length} job bị bỏ quên: ${rows.slice(0, sent.length).map((r) => `${r.queue}/${r.message_id.slice(0, 8)}`).join(', ')}`);
    }
    return sent.length;
  });
}

/** Lưới an toàn: đơn PENDING quá lâu → FAILED, nhả ghế, báo khách. */
async function expireStalePending() {
  const { rows } = await pool.query(
    `UPDATE bookings SET status = 'FAILED', error = $2, updated_at = now()
      WHERE status = 'PENDING' AND created_at < now() - make_interval(mins => $1)
      RETURNING id, user_id, showtime_id, seat_ids, hold_token`,
    [config.pendingTimeoutMinutes, `Quá ${config.pendingTimeoutMinutes} phút chưa xử lý được, đơn bị hủy`]);
  for (const b of rows) {
    const holdValue = `${b.user_id}:${b.hold_token}`;
    const pinned = `${PAYING_PREFIX}${b.hold_token}`;
    const keys = b.seat_ids.map((id) => seatKey(b.showtime_id, id));
    // Chỉ nhả ghế còn thuộc lượt giữ của đơn này (đang giữ hoặc đã bị Worker ghim)
    const idx = await redis.eval(
      `local out = {}
       for i, key in ipairs(KEYS) do
         local v = redis.call('GET', key)
         if v == ARGV[1] or v == ARGV[2] then
           redis.call('DEL', key); redis.call('SREM', 'expiry:known', string.sub(key, 6)); table.insert(out, i)
         end
       end
       return out`, keys.length, ...keys, holdValue, pinned);
    await redis.del(holdKey(b.hold_token), holdSeatsKey(b.hold_token), userHoldKey(b.showtime_id, b.user_id));
    const released = idx.map((i) => b.seat_ids[i - 1]);
    if (released.length) realtime.toShowtime(b.showtime_id, 'seats_released', { seatIds: released, reason: 'stale' });
    realtime.toUser(b.user_id, 'booking_result', { bookingId: b.id, status: 'FAILED', error: 'Quá thời gian xử lý' });
    log(`[cleanup] đơn ${b.id} PENDING quá ${config.pendingTimeoutMinutes} phút → FAILED, nhả ghế ${released.join(',') || '(không còn)'}`);
  }
  return rows.length;
}

/** Dọn dòng outbox đã gửi lâu rồi để bảng không phình */
const purgeOld = () => pool.query(`DELETE FROM outbox WHERE published_at < now() - interval '1 day'`);

/** Chạy các vòng nền; trả về hàm dừng (gọi khi tắt êm) */
function startOutboxLoops() {
  let stopped = false;
  let running = Promise.resolve();
  const loop = (fn, ms, name) => {
    const t = setInterval(() => {
      if (stopped) return;
      running = running.then(fn).catch((e) => log(`[${name}]`, e.message));
    }, ms);
    t.unref();
    return t;
  };
  const timers = [
    loop(relayOnce, config.outboxRelayMs, 'relay'),
    loop(expireStalePending, 30000, 'cleanup'),
    loop(purgeOld, 3600000, 'purge'),
  ];
  return async () => {
    stopped = true;
    timers.forEach(clearInterval);
    await running.catch(() => {});
  };
}

module.exports = { enqueue, publishNow, relayOnce, expireStalePending, startOutboxLoops };
