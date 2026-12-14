// Giữ ghế / nhả ghế.
//
// Mỗi người có MỘT "lượt giữ" (holdToken) cho mỗi suất chiếu, giống giỏ hàng:
//  - Bấm ghế đầu tiên → tạo lượt giữ mới, bắt đầu đếm ngược (mặc định 5 phút).
//  - Bấm thêm ghế    → ghế mới được khóa với CÙNG holdToken và cùng thời điểm hết hạn.
//  - Bấm lại ghế của mình → nhả riêng ghế đó.
// Ghế bị khóa ngay khi bấm nên mọi khách khác thấy ghế chuyển vàng tức thì.
// Mọi thay đổi lượt giữ đều là một script Lua nguyên tử (xem seatLock.js, S1).
const crypto = require('crypto');
const { pool } = require('../infra/db');
const { redis } = require('../infra/redis');
const config = require('../config');
const { HttpError } = require('../errors');
const { getSettings } = require('./settings');
const { getShowtime, seatLabel, seatLock, assertBookable } = require('./catalogService');
const { holdKey, holdSeatsKey } = require('./seatLock');
const realtime = require('../realtime/socket');

const MIN_REMAINING_MS = 2000; // lượt giữ sắp hết hạn thì tạo lượt mới thay vì gộp vào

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
  [-3]: [400, `Chỉ được giữ tối đa ${config.maxSeatsPerHold} ghế`],
  [-5]: [403, 'Lượt giữ ghế không hợp lệ'],
};

/**
 * Giữ ghế. Có holdToken còn hạn → gộp ghế mới vào lượt giữ đó; không có → tạo lượt giữ mới.
 */
async function holdSeats(user, showtimeId, rawSeatIds, existingToken) {
  const seatIds = parseSeatIds(rawSeatIds);
  const st = await getShowtime(showtimeId);
  if (!st) throw new HttpError(404, 'Không tìm thấy suất chiếu');
  assertBookable(st);                                                    // S3
  if (seatIds.some((id) => !st.seatById.has(id))) throw new HttpError(400, 'Ghế không thuộc phòng chiếu này');
  const broken = seatIds.find((id) => st.seatById.get(id).type === 'broken');
  if (broken) throw new HttpError(409, `Ghế ${seatLabel(st.seatById.get(broken))} đang hỏng, không bán`);

  let hold = await getHold(existingToken);
  if (hold) {
    if (hold.userId !== user.id || hold.showtimeId !== showtimeId) throw new HttpError(403, 'Lượt giữ ghế không hợp lệ');
    if (hold.paying) throw new HttpError(409, 'Đơn đang thanh toán, không thêm ghế được');
    if (hold.expiresAt - Date.now() < MIN_REMAINING_MS) hold = null;
  }
  const newIds = hold ? seatIds.filter((id) => !hold.seatIds.includes(id)) : seatIds;
  if (newIds.length === 0) {
    return { holdToken: hold.holdToken, showtimeId, seatIds: hold.seatIds, addedSeatIds: [], expiresAt: hold.expiresAt };
  }

  // Ghế đã bán (đọc từ PostgreSQL – nguồn dữ liệu chính thức)
  const sold = await pool.query(
    `SELECT seat_id FROM tickets WHERE showtime_id = $1 AND seat_id = ANY($2::int[]) AND status = 'VALID' LIMIT 1`,
    [showtimeId, newIds]);
  if (sold.rowCount > 0) {
    await redis.incr('stats:hold_conflict');
    const label = seatLabel(st.seatById.get(sold.rows[0].seat_id));
    throw new HttpError(409, `Ghế ${label} đã được bán`, { seatId: sold.rows[0].seat_id });
  }

  const { lockEnabled, holdTtl } = await getSettings();
  const holdToken = hold ? hold.holdToken : crypto.randomUUID();
  const expiresAt = hold ? hold.expiresAt : Date.now() + holdTtl * 1000;
  const ttl = Math.max(1, Math.ceil((expiresAt - Date.now()) / 1000)); // ghế thêm sau hết hạn CÙNG lúc
  const value = `${user.id}:${holdToken}`;
  // giữ thông tin lượt giữ lâu hơn khóa ghế một chút, để còn dùng khi thanh toán
  const holdKeyTtl = holdTtl + config.paymentExtendSeconds + 60;

  let added;
  if (lockEnabled) {
    // BẬT khóa: một script Lua nguyên tử vừa khóa ghế vừa cập nhật lượt giữ
    const r = await seatLock.holdAdd({
      token: holdToken, showtimeId, seatIds: newIds, value, ttl, max: config.maxSeatsPerHold,
      userId: user.id, expiresAt, holdKeyTtl, isNew: !hold,
    });
    if (r.code === -1) throw new HttpError(409, 'Lượt giữ ghế đã hết hạn, hãy chọn lại');
    if (r.code === -4) {
      await redis.incr('stats:hold_conflict');
      throw new HttpError(409, `Ghế ${seatLabel(st.seatById.get(r.conflictSeatId))} đã có người chọn`, { seatId: r.conflictSeatId });
    }
    if (LUA_ERRORS[r.code]) throw new HttpError(...LUA_ERRORS[r.code]);
    added = r.added;
  } else {
    // TẮT khóa: GET rồi SET (cố ý sai để demo race condition)
    if ((hold ? hold.seatIds.length : 0) + newIds.length > config.maxSeatsPerHold) throw new HttpError(...LUA_ERRORS[-3]);
    const r = await seatLock.holdUnsafe(showtimeId, newIds, value, ttl);
    if (!r.ok) {
      await redis.incr('stats:hold_conflict');
      throw new HttpError(409, `Ghế ${seatLabel(st.seatById.get(r.conflictSeatId))} đã có người chọn`, { seatId: r.conflictSeatId });
    }
    const m = redis.multi().sadd(holdSeatsKey(holdToken), ...newIds).expire(holdSeatsKey(holdToken), holdKeyTtl);
    if (!hold) {
      m.hset(holdKey(holdToken), { userId: user.id, showtimeId: String(showtimeId), expiresAt: String(expiresAt) })
        .expire(holdKey(holdToken), holdKeyTtl);
    }
    await m.exec();
    added = newIds;
  }

  await redis.incr('stats:hold_ok');
  const allIds = (await redis.smembers(holdSeatsKey(holdToken))).map(Number).sort((a, b) => a - b);
  realtime.toShowtime(showtimeId, 'seats_held', { seatIds: added, userId: user.id });
  return { holdToken, showtimeId, seatIds: allIds, addedSeatIds: added, expiresAt, ttl, lockEnabled };
}

/** Nhả ghế: không truyền seatIds = nhả tất cả; có seatIds = chỉ nhả những ghế đó. */
async function releaseSeats(user, holdToken, onlySeatIds = null) {
  const hold = await getHold(holdToken);
  if (!hold) throw new HttpError(404, 'Lượt giữ ghế không tồn tại hoặc đã hết hạn');
  if (hold.userId !== user.id) throw new HttpError(403, 'Không phải ghế bạn đang giữ');
  const ids = onlySeatIds ? onlySeatIds.filter((id) => hold.seatIds.includes(id)) : hold.seatIds;
  if (ids.length === 0) return { holdToken, seatIds: hold.seatIds, expiresAt: hold.expiresAt };

  const r = await seatLock.holdRemove({
    token: holdToken, showtimeId: hold.showtimeId, seatIds: ids, value: `${user.id}:${holdToken}`, userId: user.id,
  });
  if (r.code === -1) throw new HttpError(404, 'Lượt giữ ghế không tồn tại hoặc đã hết hạn');
  if (LUA_ERRORS[r.code]) throw new HttpError(...LUA_ERRORS[r.code]);
  const remaining = hold.seatIds.filter((id) => !r.removed.includes(id));
  if (r.removed.length > 0) realtime.toShowtime(hold.showtimeId, 'seats_released', { seatIds: r.removed });
  return { holdToken: remaining.length ? holdToken : null, seatIds: remaining, expiresAt: hold.expiresAt };
}

/** Xóa hẳn một lượt giữ (dùng khi tạo đơn thất bại) */
async function dropHold(hold) {
  await seatLock.release(hold.showtimeId, hold.seatIds, `${hold.userId}:${hold.holdToken}`);
  await redis.del(holdKey(hold.holdToken), holdSeatsKey(hold.holdToken));
  realtime.toShowtime(hold.showtimeId, 'seats_released', { seatIds: hold.seatIds });
}

module.exports = { holdSeats, releaseSeats, getHold, dropHold };
