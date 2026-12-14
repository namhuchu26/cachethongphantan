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
//
// Hạng mục 3 – NGƯỜI ĐANG GIỮ KHÓA HỢP LỆ LUÔN THẮNG. Thứ tự xử lý một đơn:
//   1. GHIM khóa (Lua nguyên tử): ghế vẫn là "{userId}:{holdToken}" thì đổi thành "PAYING:{holdToken}"
//      TTL 60 giây. Khóa đã hết hạn / đã sang tay người khác → FAILED ngay, CHƯA trừ tiền.
//   2. Trừ tiền ở cổng thanh toán.
//   3. Transaction PostgreSQL: ghi fencing token của từng ghế vào seat_fence, chỉ khi LỚN HƠN token
//      đã lưu (Worker "đứng hình" lâu với lượt giữ cũ sẽ bị chặn) → ghi vé (UNIQUE) → PAID.
//   4. Đánh dấu SOLD trên Redis – chỉ những ghế còn đang bị chính đơn này ghim.
// Cờ config:fencing_enabled = 0 tắt bước 1 và kiểm tra fencing ở bước 3 để demo trước/sau (D16).
//
// Hạng mục 4: chạy 2 bản (payment-worker-1, -2). RabbitMQ chia job cho cả hai; job chưa ACK của
// bản chết được giao lại cho bản còn sống. Kiểm tra trạng thái + SELECT … FOR UPDATE + idempotency
// key ở cổng thanh toán làm cho lần xử lý thứ hai (nếu có) không có tác dụng.
require('./tracing');                    // giai đoạn 4: OpenTelemetry – nạp trước mọi thư viện khác
const amqp = require('amqplib');
const http = require('http');
const promClient = require('prom-client');
const crypto = require('crypto');
const Redis = require('ioredis');
const { Emitter } = require('@socket.io/redis-emitter');

const NAME = process.env.WORKER_NAME || 'payment-worker';
const DLX = 'payments.dlx';
const PIN_TTL = Number(process.env.PIN_TTL_SECONDS || 60);
const MAX_RETRIES = 3;
const GATEWAY = process.env.GATEWAY_URL || 'http://localhost:4000';
const GATEWAY_TIMEOUT_MS = Number(process.env.GATEWAY_TIMEOUT_MS || 5000);

// Giai đoạn 4: bản cụm tự tìm bản chính PostgreSQL qua Patroni (xem db.js)
const { pool, isDbOutage } = require('./db');
// Giai đoạn 3: Redis qua Sentinel (tự nối sang master mới sau failover), xem booking-service/src/infra/redisOptions.js
function redisArgs() {
  const list = process.env.REDIS_SENTINELS;
  if (!list) return [process.env.REDIS_URL || 'redis://localhost:6380', { password: process.env.REDIS_PASSWORD }];
  return [{
    sentinels: list.split(',').map((h) => { const [host, port] = h.trim().split(':'); return { host, port: Number(port || 26379) }; }),
    name: process.env.REDIS_MASTER_NAME || 'mymaster',
    password: process.env.REDIS_PASSWORD,
    failoverDetector: true,
    reconnectOnError: (err) => (/^(READONLY|NOREPLICAS)/.test(err.message) ? 2 : false),
    retryStrategy: (times) => Math.min(times * 200, 1000),
  }];
}
const AMQP_URLS = (process.env.AMQP_URLS || process.env.AMQP_URL || 'amqp://localhost:5672').split(',').map((u) => u.trim()).filter(Boolean);
const QUORUM = { 'x-queue-type': 'quorum' };
const redis = new Redis(...redisArgs());

// ---------------- Số liệu cho Prometheus (giai đoạn 4, hạng mục 7) – GET :9101/metrics ----------------
const metrics = new promClient.Registry();
metrics.setDefaultLabels({ server: NAME });
promClient.collectDefaultMetrics({ register: metrics });
const jobsTotal = new promClient.Counter({
  name: 'cinema_worker_jobs_total', help: 'Job đã xử lý theo hàng đợi và kết quả',
  labelNames: ['queue', 'result'], registers: [metrics],
});
const jobSeconds = new promClient.Histogram({
  name: 'cinema_worker_job_duration_seconds', help: 'Thời gian xử lý một job (từ lúc nhận tới lúc ACK)',
  labelNames: ['queue'], buckets: [0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30], registers: [metrics],
});
http.createServer(async (req, res) => {
  if (req.url !== '/metrics') { res.writeHead(404).end(); return; }
  res.writeHead(200, { 'Content-Type': metrics.contentType }).end(await metrics.metrics());
}).listen(Number(process.env.METRICS_PORT || 9101));
const emitter = new Emitter(redis);   // phát sự kiện Socket.IO tới mọi Booking Server qua Redis
redis.on('error', (e) => log('[redis]', e.message));

// Hạng mục 3 – ghim khóa. ARGV: [giá trị lượt giữ, giá trị đã ghim, ttl].
// Mỗi ghế phải đang là lượt giữ của đơn, đã bị chính đơn này ghim (job giao lại), hoặc đã hết hạn
// mà CHƯA ai giữ lại (không có ai hợp lệ hơn) thì mới ghim. Ghế đã sang tay người khác / đã bán → thua.
// Trả về 0 nếu thành công, ngược lại vị trí (1-based) của ghế đầu tiên không còn thuộc đơn.
redis.defineCommand('seatPin', {
  lua: `for i, key in ipairs(KEYS) do
          local v = redis.call('GET', key)
          if v and v ~= ARGV[1] and v ~= ARGV[2] then return i end
        end
        for i, key in ipairs(KEYS) do redis.call('SET', key, ARGV[2], 'EX', ARGV[3]) end
        return 0`,
});
// Đánh dấu đã bán. ARGV[1] = '1' (fencing bật): chỉ đổi khóa đang bị đơn này ghim / giữ, hoặc đã
// mất; không đè lên lượt giữ của người khác. ARGV[1] = '0': đè hết (hành vi cũ, để so sánh).
redis.defineCommand('seatMarkSold', {
  lua: `for i, key in ipairs(KEYS) do
          local v = redis.call('GET', key)
          if ARGV[1] == '0' or v == false or v == ARGV[2] or v == ARGV[3] then redis.call('SET', key, 'SOLD') end
        end
        return 1`,
});
// Nhả những ghế còn thuộc đơn này (đang giữ hoặc đã ghim); trả về vị trí các ghế đã nhả
redis.defineCommand('seatReleaseOwned', {
  lua: `local out = {}
        for i, key in ipairs(KEYS) do
          local v = redis.call('GET', key)
          if v == ARGV[1] or v == ARGV[2] then
            redis.call('DEL', key); redis.call('SREM', 'expiry:known', string.sub(key, 6)); table.insert(out, i)
          end
        end
        return out`,
});
// F5: mở bán lại ghế của vé đã hủy – chỉ xóa key đang là SOLD
redis.defineCommand('seatUnsell', {
  lua: `local out = {}
        for i, key in ipairs(KEYS) do
          if redis.call('GET', key) == 'SOLD' then
            redis.call('DEL', key); redis.call('SREM', 'expiry:known', string.sub(key, 6)); table.insert(out, i)
          end
        end
        return out`,
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const seatKeys = (showtimeId, seatIds) => seatIds.map((id) => `seat:${showtimeId}:${id}`);
const newCode = () => crypto.randomBytes(4).toString('hex').toUpperCase();
const log = (...a) => console.log(new Date().toISOString(), `[${NAME}]`, ...a);
const holdValue = (job) => `${job.userId}:${job.holdToken}`;
const pinnedValue = (job) => `PAYING:${job.holdToken}`;
const fencingEnabled = async () => (await redis.get('config:fencing_enabled')) !== '0';
const holdKeys = (job) => [`hold:${job.holdToken}`, `hold:${job.holdToken}:seats`, `userhold:${job.showtimeId}:${job.userId}`];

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
  const idx = await redis.seatReleaseOwned(keys.length, ...keys, holdValue(job), pinnedValue(job));
  await redis.eval(   // xóa lượt giữ; userhold chỉ xóa nếu vẫn trỏ tới lượt giữ này
    `redis.call('DEL', KEYS[1], KEYS[2]) if redis.call('GET', KEYS[3]) == ARGV[1] then redis.call('DEL', KEYS[3]) end return 1`,
    3, ...holdKeys(job), job.holdToken);
  const released = idx.map((i) => job.seatIds[i - 1]);
  if (released.length) {
    emitter.to(`showtime:${job.showtimeId}`).emit('seats_released',
      { showtimeId: job.showtimeId, seatIds: released, by: NAME });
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
  log(`[FAILED] booking ${job.bookingId}: ${finalReason} rid=${job.requestId || '-'}`);
}

async function processPayment(job) {
  // FOR UPDATE: câu này bị TỪ CHỐI trên bản chỉ đọc (25006) → db.js tìm lại bản chính rồi thử lại.
  // Một SELECT thường trên bản phụ / bản chính cũ vừa bị hạ cấp sẽ "thành công" với dữ liệu cũ (xem D11).
  const pre = await pool.query(
    `SELECT b.status, b.total, s.status AS showtime_status FROM bookings b
       JOIN showtimes s ON s.id = b.showtime_id WHERE b.id = $1 FOR UPDATE OF b`, [job.bookingId]);
  const status = pre.rows[0]?.status;
  if (!status) {
    // Outbox ghi job CÙNG transaction với đơn: có job là chắc chắn có đơn. Không thấy đơn = đang đọc nhầm
    // chỗ (hoặc đơn bị xóa khi reset demo) → coi là lỗi TẠM THỜI, không ACK bỏ job như trước.
    throw new Error(`chưa thấy đơn ${job.bookingId} trong bản chính – thử lại`);
  }
  if (status !== 'PENDING') {
    log(`[SKIP] booking ${job.bookingId} đã xử lý trước đó (${status})`);
    // Đơn đã bị đánh FAILED (vd. job dọn đơn quá hạn) mà lần giao trước đã lỡ trừ tiền → hoàn lại
    if (status === 'FAILED') await compensate(job.bookingId, pre.rows[0].total).catch(() => {});
    return;
  }
  if (pre.rows[0].showtime_status !== 'scheduled') throw new BusinessError('Suất chiếu đã bị hủy');
  log(`[START] booking ${job.bookingId} ghế ${job.seatIds.join(',')} rid=${job.requestId || '-'}`);

  const fencing = await fencingEnabled();
  const keys = seatKeys(job.showtimeId, job.seatIds);
  // Bước 1: GHIM khóa – kể từ đây không ai giữ được các ghế này. Thất bại → chưa trừ tiền.
  if (fencing) {
    const bad = await redis.seatPin(keys.length, ...keys, holdValue(job), pinnedValue(job), PIN_TTL);
    if (bad !== 0) {
      throw new BusinessError('Hết thời gian giữ ghế trước khi kịp thanh toán, ghế đã thuộc về người khác (chưa trừ tiền)');
    }
  }

  // Bước 2: trừ tiền (idempotent theo bookingId: giao lại job cũng không trừ hai lần)
  const charge = await gatewayCommand('charges', `charge-${job.bookingId}`,
    { amount: pre.rows[0].total, reference: job.bookingId });
  if (charge.status !== 'succeeded') throw new BusinessError('Thẻ bị từ chối');
  await pool.query('UPDATE bookings SET payment_ref = $2 WHERE id = $1', [job.bookingId, charge.id]);

  // Bước 3: ghi vé trong một transaction
  const client = await pool.connect();
  const code = newCode();
  try {
    await client.query('BEGIN');
    const b = await client.query('SELECT status FROM bookings WHERE id = $1 FOR UPDATE', [job.bookingId]);
    if (b.rows[0].status !== 'PENDING') {           // Worker khác (hoặc lần giao trước) đã xử lý
      await client.query('ROLLBACK');
      log(`[SKIP] booking ${job.bookingId} vừa được xử lý ở nơi khác (${b.rows[0].status})`);
      if (b.rows[0].status === 'FAILED') await compensate(job.bookingId, pre.rows[0].total).catch(() => {});
      return;
    }
    // Fencing token: chỉ ghi khi token của đơn LỚN HƠN token lớn nhất đã dùng cho ghế đó
    if (fencing && Array.isArray(job.fenceTokens) && job.fenceTokens.length === job.seatIds.length) {
      const f = await client.query(
        `INSERT INTO seat_fence (showtime_id, seat_id, token)
         SELECT $1, u.seat_id, u.token FROM unnest($2::int[], $3::bigint[]) AS u(seat_id, token)
         ON CONFLICT (showtime_id, seat_id) DO UPDATE SET token = EXCLUDED.token
           WHERE seat_fence.token < EXCLUDED.token`,
        [job.showtimeId, job.seatIds, job.fenceTokens]);
      if (f.rowCount < job.seatIds.length) {
        throw new BusinessError('Lượt giữ ghế đã cũ – đã có lượt giữ mới hơn cho ghế này (fencing token bị từ chối)');
      }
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

  // Bước 4: SOLD trên Redis
  await redis.seatMarkSold(keys.length, ...keys, fencing ? '1' : '0', holdValue(job), pinnedValue(job));
  await redis.eval(
    `redis.call('DEL', KEYS[1], KEYS[2]) if redis.call('GET', KEYS[3]) == ARGV[1] then redis.call('DEL', KEYS[3]) end return 1`,
    3, ...holdKeys(job), job.holdToken);
  await redis.incr(`stats:worker:${NAME}`).catch(() => {});
  emitter.to(`showtime:${job.showtimeId}`).emit('seats_sold',
    { showtimeId: job.showtimeId, seatIds: job.seatIds, by: NAME });
  emitter.to(`user:${job.userId}`).emit('booking_result', { bookingId: job.bookingId, status: 'PAID', code });
  log(`[PAID] booking ${job.bookingId} ghế ${job.seatIds.join(',')} mã ${code} rid=${job.requestId || '-'}`);
}

// ---------------- Hoàn tiền khi hủy vé (F5, Saga) ----------------
async function processRefund(job) {
  const { rows } = await pool.query(
    `SELECT b.id, b.status, b.total, b.user_id, b.showtime_id, b.payment_ref, rf.status AS refund_status
       FROM bookings b JOIN refunds rf ON rf.booking_id = b.id WHERE b.id = $1 FOR UPDATE OF b`, [job.bookingId]);
  const b = rows[0];
  if (!b) throw new Error(`chưa thấy đơn hủy ${job.bookingId} trong bản chính – thử lại`);   // như processPayment
  if (b.status !== 'CANCELLING') {
    log(`[SKIP] refund ${job.bookingId}: trạng thái ${b.status}`);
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
      { showtimeId: b.showtime_id, seatIds, by: NAME, reason: 'cancelled' });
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
// ---------------- Kết nối + vòng consume dùng chung ----------------
// Giai đoạn 3: cụm RabbitMQ 3 nút. Thử lần lượt từng nút (bắt đầu ở nút khác nhau cho mỗi worker).
const mqHost = (url) => url.replace(/^amqps?:\/\/[^@]*@/, '').replace(/\/.*$/, '');
async function connectAny() {
  const start = [...NAME].reduce((a, c) => a + c.charCodeAt(0), 0) % AMQP_URLS.length;
  let lastErr;
  for (let i = 0; i < AMQP_URLS.length; i++) {
    const url = AMQP_URLS[(start + i) % AMQP_URLS.length];
    try { return { conn: await amqp.connect(url, { timeout: 3000 }), url }; } catch (err) { lastErr = err; }
  }
  throw lastErr;
}

// Kênh có thể đã đóng (mất kết nối giữa lúc đang xử lý) → ack/nack ném lỗi. Không sao: tin chưa ACK
// sẽ được RabbitMQ giao lại, và xử lý lại là idempotent.
const safe = (fn) => { try { fn(); } catch (err) { log('[mq] không ack được (kênh đã đóng):', err.message); } };

function consume(ch, queue, handle, onBusinessError) {
  return ch.consume(queue, async (msg) => {
    if (!msg) return;
    let job;
    try {
      job = JSON.parse(msg.content.toString());
    } catch {
      safe(() => ch.nack(msg, false, false)); // message hỏng → dead-letter
      return;
    }
    const retries = Number(msg.properties.headers?.['x-retries'] || 0);
    const done = jobSeconds.startTimer({ queue });
    const result = (r) => { jobsTotal.inc({ queue, result: r }); done(); };
    try {
      await handle(job);
      safe(() => ch.ack(msg));                       // CHỈ ack khi đã ghi xong
      result('ok');
    } catch (err) {
      if (err instanceof BusinessError) {            // lỗi nghiệp vụ: không thử lại
        await onBusinessError(job, err.message).catch((e) => log(`[${queue}] xử lý lỗi thất bại:`, e.message));
        safe(() => ch.ack(msg));
        result('failed');
      } else if (isDbOutage(err) || /MaxRetriesPerRequest|Connection is closed|READONLY|All sentinels/.test(err.message)) {
        // Giai đoạn 4: PostgreSQL/Redis đang chuyển bản chính (~30 giây). Không phải lỗi của đơn → chờ rồi
        // trả lại hàng đợi, KHÔNG tính vào số lần thử (nếu tính, đơn sẽ vào DLQ và bị FAILED oan).
        log(`[CHỜ HẠ TẦNG] ${queue} ${job.bookingId}: ${err.message} → thử lại sau 3 giây`);
        await sleep(3000);
        safe(() => ch.nack(msg, false, true));
        result('infra_wait');
      } else if (retries < MAX_RETRIES) {            // lỗi tạm thời (DB/Redis/cổng chập chờn): thử lại
        log(`[RETRY ${retries + 1}/${MAX_RETRIES}] ${queue} ${job.bookingId}: ${err.message}`);
        await sleep(2000);
        try {
          // Gửi bản thử lại và CHỜ quorum queue xác nhận rồi mới ack bản cũ → không mất job
          ch.sendToQueue(queue, msg.content, {
            persistent: true, contentType: 'application/json', headers: { 'x-retries': retries + 1 },
          });
          await ch.waitForConfirms();
          ch.ack(msg);
        } catch (e) {
          log(`[RETRY] không gửi lại được (${e.message}) – để RabbitMQ giao lại`);
        }
        result('retry');
      } else {                                       // thử mãi không được → dead-letter queue
        log(`[DEAD-LETTER] ${queue} ${job.bookingId}: ${err.message}`);
        safe(() => ch.nack(msg, false, false));
        result('dead_letter');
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
      safe(() => ch.ack(msg));
    } catch (err) {
      log(`[${dlq}] chưa xử lý được, để lại trong DLQ:`, err.message);
      await sleep(5000);
      safe(() => ch.nack(msg, false, true));
    }
  }, { noAck: false });
}

let current = null;   // { conn, ch }
let stopping = false;

/** Nối tới một nút, khai báo hàng đợi (quorum), đăng ký consumer. Mất kết nối → tự làm lại. */
async function startConsuming() {
  const { conn, url } = await connectAny();
  conn.on('error', (err) => log('[mq] lỗi kết nối:', err.message));
  const ch = await conn.createConfirmChannel();
  ch.on('error', (err) => log('[mq] lỗi kênh:', err.message));
  await ch.assertExchange(DLX, 'direct', { durable: true });
  for (const q of ['payments', 'refunds']) {
    await ch.assertQueue(`${q}.dlq`, { durable: true, arguments: QUORUM });
    await ch.bindQueue(`${q}.dlq`, DLX, `${q}.dlq`);
    await ch.assertQueue(q, { durable: true, deadLetterExchange: DLX, deadLetterRoutingKey: `${q}.dlq`, arguments: QUORUM });
  }
  await ch.prefetch(5); // mỗi lần nhận tối đa 5 job chưa ACK
  await consume(ch, 'payments', processPayment, markFailed);
  await consume(ch, 'refunds', processRefund, markRefundFailed);
  await consumeDlq(ch, 'payments.dlq', (job) => markFailed(job, 'Lỗi hệ thống khi thanh toán, đã thử nhiều lần'));
  await consumeDlq(ch, 'refunds.dlq', (job) => markRefundFailed(job, 'Lỗi hệ thống khi hoàn tiền, đã thử nhiều lần'));
  current = { conn, ch };
  log(`[mq] đã nối ${mqHost(url)}, đang chờ job trên "payments" và "refunds"`);
  const lost = () => {
    if (current?.conn !== conn) return;
    current = null;
    if (stopping) return;
    log(`[mq] mất kết nối tới ${mqHost(url)} → nối lại sang nút khác`);
    connectLoop();
  };
  conn.on('close', lost);
  ch.on('close', () => { if (!stopping) conn.close().catch(() => {}); });
}

async function connectLoop() {
  for (let i = 1; !stopping; i++) {
    try {
      await startConsuming();
      return;
    } catch (err) {
      if (i === 1 || i % 10 === 0) log(`[mq] chưa kết nối được (lần ${i}): ${err.message}`);
      await sleep(Math.min(500 * i, 3000));
    }
  }
}

async function main() {
  // Nhịp tim cho trang Vận hành (hạng mục 4: thấy được 2 worker sống/chết)
  const startedAt = Date.now();
  const beat = () => redis.set(`node:${NAME}`, JSON.stringify({
    name: NAME, kind: 'worker', startedAt, at: Date.now(), mq: current ? 'ok' : 'đang nối lại',
  }), 'EX', 6).catch(() => {});
  beat();
  setInterval(beat, 2000);
  await connectLoop();

  const shutdown = async () => {
    log('dừng');
    stopping = true;
    await redis.del(`node:${NAME}`).catch(() => {});
    await current?.ch.close().catch(() => {});
    await current?.conn.close().catch(() => {});
    process.exit(0);
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

main().catch((err) => { console.error(err); process.exit(1); });
