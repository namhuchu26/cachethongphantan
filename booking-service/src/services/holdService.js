// Giữ ghế / nhả ghế.
//
// Mỗi người có MỘT "lượt giữ" (holdToken) cho mỗi suất chiếu, giống giỏ hàng:
//  - Bấm ghế đầu tiên → tạo lượt giữ mới, bắt đầu đếm ngược (mặc định 5 phút).
//  - Bấm thêm ghế    → ghế mới được khóa với CÙNG holdToken và cùng thời điểm hết hạn.
//  - Bấm lại ghế của mình → nhả riêng ghế đó.
// Ghế bị khóa ngay khi bấm nên mọi khách khác thấy ghế chuyển vàng tức thì.
// Mọi thay đổi lượt giữ đều là một script Lua nguyên tử (xem seatLock.js, S1).
//
// Hạng mục 2: mỗi người chỉ có MỘT lượt giữ đang mở cho mỗi suất. Gửi yêu cầu giữ ghế mà không
// kèm holdToken (tab mới, script) thì ghế được gộp vào lượt giữ đang mở, nên tổng số ghế một
// người giữ được ở một suất vẫn ≤ 8 – không thể giữ hết rạp bằng cách mở nhiều lượt giữ.
// Hạng mục 4: thời điểm hết hạn tính bằng giờ của Redis (một đồng hồ chung), trình duyệt đếm
// ngược theo số mili giây còn lại (ttlMs) chứ không theo giờ của máy khách.
const crypto = require('crypto');
const { pool } = require('../infra/db');
const { redis, redisNowMs, waitReplica } = require('../infra/redis');
const config = require('../config');
const { HttpError } = require('../errors');
const { getSettings } = require('./settings');
const { getShowtime, seatLabel, seatLock, assertBookable } = require('./catalogService');
const { holdKey, holdSeatsKey, userHoldKey } = require('./seatLock');
const realtime = require('../realtime/socket');
const metrics = require('../metrics');

const MIN_REMAINING_MS = 2000; // lượt giữ sắp hết hạn thì tạo lượt mới thay vì gộp vào
const MAX_PAY_EXTEND = 600;     // gia hạn khi thanh toán tối đa (đổi ở trang Vận hành trong khoảng 5–600 giây)

function parseSeatIds(raw) {
  if (!Array.isArray(raw) || raw.length === 0) throw new HttpError(400, 'Chưa chọn ghế');
  const ids = [...new Set(raw.map(Number))];
  if (ids.some((id) => !Number.isInteger(id))) throw new HttpError(400, 'Mã ghế không hợp lệ');
  return ids.sort((a, b) => a - b);
}

async function getHold(holdToken) {
  if (!holdToken || typeof holdToken !== 'string') return null;
  const [[, h], [, members]] = await redis.multi()
    .hgetall(holdKey(holdToken)).smembers(holdSeatsKey(holdToken)).exec();
  if (!h || !h.userId) return null;
  return {
    holdToken,
    userId: h.userId,
    showtimeId: Number(h.showtimeId),
    seatIds: members.map(Number).sort((a, b) => a - b),
    expiresAt: Number(h.expiresAt),
    paying: h.paying === '1',
  };
}

const LUA_ERRORS = {
  [-2]: [409, 'Đơn đang thanh toán, không đổi ghế được'],
  [-3]: [400, `Chỉ được giữ tối đa ${config.maxSeatsPerHold} ghế mỗi suất`],
  [-5]: [403, 'Lượt giữ ghế không hợp lệ'],
};

const conflict = async (st, seatId, text) => {
  await redis.incr('stats:hold_conflict');
  metrics.holds.inc({ result: 'conflict' });
  throw new HttpError(409, `Ghế ${seatLabel(st.seatById.get(seatId))} ${text}`, { seatId });
};

/**
 * BẬT khóa: một script Lua nguyên tử vừa khóa ghế, vừa cập nhật lượt giữ, vừa sinh fencing token.
 * Vòng lặp ngắn để xử lý 2 trường hợp: người dùng đã có lượt giữ đang mở (-6 → gộp vào đó),
 * hoặc lượt giữ cũ đã/sắp hết hạn (-1, -7 → tạo lượt mới).
 */
async function holdSafe(user, st, seatIds, existingToken, holdTtl) {
  let token = typeof existingToken === 'string' && existingToken ? existingToken : null;
  const holdKeyTtl = holdTtl + MAX_PAY_EXTEND + 60; // giữ thông tin lượt giữ lâu hơn khóa ghế
  for (let attempt = 0; attempt < 4; attempt++) {
    const isNew = !token;
    const holdToken = token || crypto.randomUUID();
    const r = await seatLock.holdAdd({
      token: holdToken, showtimeId: st.id, seatIds, value: `${user.id}:${holdToken}`, holdTtl,
      max: config.maxSeatsPerHold, userId: user.id, holdKeyTtl, isNew, minRemainMs: MIN_REMAINING_MS,
    });
    if (r.code === 0) return { holdToken, ...r };
    if (r.code === -6) { token = r.existingToken; continue; }        // gộp vào lượt giữ đang mở
    if (r.code === -1 || r.code === -7) { token = null; continue; }  // lượt cũ hết hạn → lượt mới
    if (r.code === -4) await conflict(st, r.conflictSeatId, 'đã có người chọn');
    if (LUA_ERRORS[r.code]) throw new HttpError(...LUA_ERRORS[r.code]);
    throw new HttpError(500, `Lỗi khóa ghế (${r.code})`);
  }
  throw new HttpError(409, 'Lượt giữ ghế vừa thay đổi, hãy thử lại');
}

/**
 * TẮT khóa: GET rồi SET bằng các bước tách rời (cố ý sai để demo race condition).
 * Vẫn theo cùng quy tắc (một lượt giữ mỗi suất, tối đa 8 ghế) nhưng không nguyên tử.
 */
async function holdUnsafe(user, st, seatIds, existingToken, holdTtl) {
  const now = await redisNowMs();
  let hold = await getHold(existingToken);
  if (!hold) hold = await getHold(await redis.get(userHoldKey(st.id, user.id)));
  if (hold && (hold.userId !== user.id || hold.showtimeId !== st.id)) throw new HttpError(...LUA_ERRORS[-5]);
  if (hold && hold.paying) hold = null;
  if (hold && hold.expiresAt - now < MIN_REMAINING_MS) hold = null;
  const newIds = hold ? seatIds.filter((id) => !hold.seatIds.includes(id)) : seatIds;
  if ((hold ? hold.seatIds.length : 0) + newIds.length > config.maxSeatsPerHold) throw new HttpError(...LUA_ERRORS[-3]);
  const holdToken = hold ? hold.holdToken : crypto.randomUUID();
  const expiresAt = hold ? hold.expiresAt : now + holdTtl * 1000;
  const ttl = Math.max(1, Math.ceil((expiresAt - now) / 1000));
  const holdKeyTtl = holdTtl + MAX_PAY_EXTEND + 60;
  if (newIds.length) {
    const r = await seatLock.holdUnsafe(st.id, newIds, `${user.id}:${holdToken}`, ttl);
    if (!r.ok) await conflict(st, r.conflictSeatId, 'đã có người chọn');
  }
  const fenceList = newIds.length ? await seatLock.nextFences(st.id, newIds) : [];
  const fences = Object.fromEntries(newIds.map((id, i) => [id, Number(fenceList[i])]));
  const m = redis.multi();
  if (newIds.length) m.sadd(holdSeatsKey(holdToken), ...newIds).expire(holdSeatsKey(holdToken), holdKeyTtl);
  if (!hold) {
    m.hset(holdKey(holdToken), { userId: user.id, showtimeId: String(st.id), expiresAt: String(expiresAt) })
      .expire(holdKey(holdToken), holdKeyTtl)
      .set(userHoldKey(st.id, user.id), holdToken, 'EX', holdKeyTtl);
  }
  newIds.forEach((id) => m.hset(holdKey(holdToken), `f${id}`, String(fences[id])));
  if (newIds.length) m.sadd('expiry:known', ...newIds.map((id) => `${st.id}:${id}`));
  await m.exec();
  return { holdToken, code: 0, expiresAt, nowMs: now, added: newIds, fences };
}

/**
 * Giữ ghế. Có holdToken còn hạn (hoặc đang có lượt giữ mở cho suất này) → gộp ghế mới vào
 * lượt giữ đó; không có → tạo lượt giữ mới.
 */
async function holdSeats(user, showtimeId, rawSeatIds, existingToken) {
  const seatIds = parseSeatIds(rawSeatIds);
  const st = await getShowtime(showtimeId);
  if (!st) throw new HttpError(404, 'Không tìm thấy suất chiếu');
  assertBookable(st);                                                    // S3
  if (seatIds.some((id) => !st.seatById.has(id))) throw new HttpError(400, 'Ghế không thuộc phòng chiếu này');
  const broken = seatIds.find((id) => st.seatById.get(id).type === 'broken');
  if (broken) throw new HttpError(409, `Ghế ${seatLabel(st.seatById.get(broken))} đang hỏng, không bán`);

  // Ghế đã bán (đọc từ PostgreSQL – nguồn dữ liệu chính thức)
  const sold = await pool.query(
    `SELECT seat_id FROM tickets WHERE showtime_id = $1 AND seat_id = ANY($2::int[]) AND status = 'VALID' LIMIT 1`,
    [showtimeId, seatIds]);
  if (sold.rowCount > 0) await conflict(st, sold.rows[0].seat_id, 'đã được bán');

  const { lockEnabled, holdTtl } = await getSettings();
  const r = lockEnabled
    ? await holdSafe(user, st, seatIds, existingToken, holdTtl)
    : await holdUnsafe(user, st, seatIds, existingToken, holdTtl);

  if (r.added.length) {
    await waitReplica(100);                     // giai đoạn 3: chờ ≥ 1 replica nhận khóa (≤ 100 ms)
    await redis.incr('stats:hold_ok');
    metrics.holds.inc({ result: 'ok' });
    realtime.toShowtime(showtimeId, 'seats_held', { seatIds: r.added, userId: user.id });
  }
  const allIds = (await redis.smembers(holdSeatsKey(r.holdToken))).map(Number).sort((a, b) => a - b);
  return {
    holdToken: r.holdToken, showtimeId, seatIds: allIds, addedSeatIds: r.added, fences: r.fences,
    expiresAt: r.expiresAt,            // theo giờ Redis – chỉ để tham khảo
    ttlMs: r.expiresAt - r.nowMs,      // trình duyệt đếm ngược theo số này
    holdTtl, lockEnabled,
  };
}

/** Nhả ghế: không truyền seatIds = nhả tất cả; có seatIds = chỉ nhả những ghế đó. */
async function releaseSeats(user, holdToken, onlySeatIds = null) {
  const hold = await getHold(holdToken);
  if (!hold) throw new HttpError(404, 'Lượt giữ ghế không tồn tại hoặc đã hết hạn');
  if (hold.userId !== user.id) throw new HttpError(403, 'Không phải ghế bạn đang giữ');
  const ids = onlySeatIds ? onlySeatIds.filter((id) => hold.seatIds.includes(id)) : hold.seatIds;
  const ttlMs = async () => hold.expiresAt - await redisNowMs();
  if (ids.length === 0) return { holdToken, seatIds: hold.seatIds, expiresAt: hold.expiresAt, ttlMs: await ttlMs() };

  const r = await seatLock.holdRemove({
    token: holdToken, showtimeId: hold.showtimeId, seatIds: ids, value: `${user.id}:${holdToken}`, userId: user.id,
  });
  if (r.code === -1) throw new HttpError(404, 'Lượt giữ ghế không tồn tại hoặc đã hết hạn');
  if (LUA_ERRORS[r.code]) throw new HttpError(...LUA_ERRORS[r.code]);
  const remaining = hold.seatIds.filter((id) => !r.removed.includes(id));
  if (r.removed.length > 0) realtime.toShowtime(hold.showtimeId, 'seats_released', { seatIds: r.removed });
  if (!remaining.length) await redis.eval(
    "if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end return 0",
    1, userHoldKey(hold.showtimeId, user.id), holdToken);
  return { holdToken: remaining.length ? holdToken : null, seatIds: remaining, expiresAt: hold.expiresAt, ttlMs: await ttlMs() };
}

module.exports = { holdSeats, releaseSeats, getHold };
