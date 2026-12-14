// Số liệu cho dashboard vận hành + các thao tác phục vụ demo.
const { pool, dbStatus } = require('../infra/db');
const { redis } = require('../infra/redis');
const { queueInfo } = require('../infra/mq');
const { infraStatus } = require('./infraStatus');
const config = require('../config');
const { getSettings } = require('./settings');
const realtime = require('../realtime/socket');

async function scanKeys(pattern) {
  const keys = [];
  let cursor = '0';
  do {
    const [next, batch] = await redis.scan(cursor, 'MATCH', pattern, 'COUNT', 500);
    cursor = next;
    keys.push(...batch);
  } while (cursor !== '0');
  return keys;
}

// Mỗi server tự ghi "nhịp tim" lên Redis 2 giây/lần, hết hạn sau 6 giây.
// Server nào không còn nhịp tim = đã chết.
function startHeartbeat() {
  const startedAt = Date.now();
  const beat = () => redis
    .set(`server:${config.serverName}`, JSON.stringify({ name: config.serverName, startedAt, at: Date.now() }), 'EX', 6)
    .catch(() => {});
  beat();
  return setInterval(beat, 2000);
}

async function getStats() {
  const [serverKeys, requestKeys] = await Promise.all([scanKeys('server:*'), scanKeys('stats:requests:*')]);
  const alive = new Map();
  if (serverKeys.length) {
    (await redis.mget(serverKeys)).filter(Boolean).forEach((v) => {
      const s = JSON.parse(v);
      alive.set(s.name, s);
    });
  }
  const names = new Set([...alive.keys(), ...requestKeys.map((k) => k.slice('stats:requests:'.length))]);
  const sorted = [...names].sort();
  const reqCounts = sorted.length
    ? await redis.mget(sorted.map((n) => `stats:requests:${n}`)) : [];
  const servers = sorted.map((name, i) => ({
    name,
    alive: alive.has(name),
    requests: Number(reqCounts[i] || 0),
    startedAt: alive.get(name)?.startedAt ?? null,
  }));

  // Hạng mục 4: payment-worker và expiry-listener (mỗi loại 2 bản) cũng ghi nhịp tim node:{tên}
  const nodeKeys = await scanKeys('node:*');
  const nodes = nodeKeys.length
    ? (await redis.mget(nodeKeys)).filter(Boolean).map((v) => JSON.parse(v)).sort((a, b) => a.name.localeCompare(b.name))
    : [];
  const leader = await redis.get('leader:expiry');

  const [holdOk, holdConflict, rateLimited, relayed, reconciled] = await redis.mget(
    'stats:hold_ok', 'stats:hold_conflict', 'stats:rate_limited', 'stats:outbox_relayed', 'stats:reconciled');
  const outbox = (await pool.query(
    'SELECT count(*)::int AS n FROM outbox WHERE published_at IS NULL')).rows[0].n;
  const byStatus = Object.fromEntries((await pool.query(
    'SELECT status, count(*)::int AS n FROM bookings GROUP BY status')).rows.map((r) => [r.status, r.n]));
  const tickets = (await pool.query(`SELECT count(*)::int AS n FROM tickets WHERE status = 'VALID'`)).rows[0].n;
  let queue = null;
  try {
    queue = await queueInfo();
    if (queue.connectedTo) queue.connectedTo = config.infraNames[queue.connectedTo.split(':')[0]] || queue.connectedTo;
  } catch { /* RabbitMQ không trả lời */ }

  return {
    answeredBy: config.serverName,
    settings: await getSettings(),
    servers,
    nodes: nodes.map((n) => ({ ...n, leader: n.kind === 'listener' && n.name === leader })),
    holds: { ok: Number(holdOk || 0), conflicts: Number(holdConflict || 0), rateLimited: Number(rateLimited || 0) },
    outbox: { unpublished: outbox, relayed: Number(relayed || 0) },
    reconciled: Number(reconciled || 0),
    chaosAllowed: config.allowChaos,
    infra: { ...(await infraStatus()), postgres: await dbStatus().catch(() => null) }, // giai đoạn 3–4
    bookings: {
      pending: byStatus.PENDING || 0, paid: byStatus.PAID || 0, failed: byStatus.FAILED || 0,
      cancelling: byStatus.CANCELLING || 0, cancelled: byStatus.CANCELLED || 0, refundFailed: byStatus.REFUND_FAILED || 0,
    },
    ticketsSold: tickets,
    queue,
  };
}

/** Xóa toàn bộ vé, đơn, khóa ghế của một suất chiếu để chạy lại demo từ đầu. */
async function resetShowtime(showtimeId) {
  const holds = (await pool.query('SELECT DISTINCT hold_token FROM bookings WHERE showtime_id = $1', [showtimeId])).rows;
  await pool.query('DELETE FROM bookings WHERE showtime_id = $1', [showtimeId]);
  const seatKeys = await scanKeys(`seat:${showtimeId}:*`);
  if (seatKeys.length) await redis.del(...seatKeys);
  const holdKeys = holds.flatMap((h) => [`hold:${h.hold_token}`, `hold:${h.hold_token}:seats`]);
  if (holdKeys.length) await redis.del(...holdKeys);
  // Lượt giữ đang mở của mọi người cho suất này. KHÔNG xóa fence:* – fencing token chỉ được tăng.
  const userHolds = await scanKeys(`userhold:${showtimeId}:*`);
  if (userHolds.length) await redis.del(...userHolds);
  // Ghế của suất này không cần quét đối chiếu nữa (đã báo seats_reset cho mọi trình duyệt)
  const known = seatKeys.map((k) => k.slice('seat:'.length));
  for (let i = 0; i < known.length; i += 500) await redis.srem('expiry:known', ...known.slice(i, i + 500));
  await redis.del('stats:hold_ok', 'stats:hold_conflict');
  realtime.toShowtime(showtimeId, 'seats_reset', {});
  return { clearedSeatKeys: seatKeys.length };
}

async function resetCounters() {
  const keys = await scanKeys('stats:*');
  if (keys.length) await redis.del(...keys);
}

module.exports = { startHeartbeat, getStats, resetShowtime, resetCounters };
