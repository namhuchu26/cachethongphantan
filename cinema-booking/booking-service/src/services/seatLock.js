// KHÓA GHẾ PHÂN TÁN – trái tim của đề tài.
//
// Mỗi ghế của một suất chiếu là một key trên Redis:
//   seat:{showtimeId}:{seatId} = "{userId}:{holdToken}"  (có TTL)  → đang giữ
//   seat:{showtimeId}:{seatId} = "SOLD"                   (không TTL) → đã bán
//   không có key                                                     → trống
//
// Mỗi lượt giữ (giống giỏ hàng) gồm hai key:
//   hold:{token}        hash: userId, showtimeId, expiresAt, paying, idemKey
//   hold:{token}:seats  set : các seatId thuộc lượt giữ
//
// Các thao tác được viết bằng Lua: Redis chạy nguyên cả script như MỘT lệnh,
// nên không bản Booking nào chen vào giữa được (loại trừ tương hỗ).
//
// S1: trước đây danh sách ghế của lượt giữ là chuỗi JSON, được đọc – sửa – ghi lại ở
// Booking Server. Hai request thêm ghế cùng lúc (2 tab, 2 bản Booking) thì request ghi
// sau đè mất ghế của request ghi trước → ghế bị khóa nhưng không nằm trong đơn.
// Nay "khóa ghế + cập nhật danh sách" nằm trong CÙNG một script Lua (HOLD_ADD).

const SOLD = 'SOLD';

const seatKey = (showtimeId, seatId) => `seat:${showtimeId}:${seatId}`;
const holdKey = (token) => `hold:${token}`;
const holdSeatsKey = (token) => `hold:${token}:seats`;

// Giữ TẤT CẢ ghế hoặc KHÔNG giữ ghế nào. Trả về 0 nếu thành công,
// ngược lại trả về vị trí (1-based) của ghế đầu tiên đã có người giữ/đã bán.
const HOLD_SCRIPT = `
for i, key in ipairs(KEYS) do
  if redis.call('EXISTS', key) == 1 then return i end
end
for i, key in ipairs(KEYS) do
  redis.call('SET', key, ARGV[1], 'EX', ARGV[2])
end
return 0`;

// Thêm ghế vào lượt giữ (mới hoặc đang có) – nguyên tử.
// KEYS: [hold, holdSeats, seat...]   ARGV: [value, ttl, max, userId, showtimeId, expiresAt, holdKeyTtl, isNew, seatId...]
// Trả về {0, seatId vừa thêm...} hoặc mã lỗi: -1 lượt giữ không còn, -2 đang thanh toán,
// -3 quá số ghế, {-4, seatId} ghế đã có người, -5 lượt giữ của người khác.
const HOLD_ADD_SCRIPT = `
local isNew = ARGV[8] == '1'
if not isNew then
  if redis.call('EXISTS', KEYS[1]) == 0 then return {-1} end
  if redis.call('HGET', KEYS[1], 'userId') ~= ARGV[4] then return {-5} end
  if redis.call('HGET', KEYS[1], 'paying') == '1' then return {-2} end
end
local add = {}
for i = 3, #KEYS do
  if redis.call('SISMEMBER', KEYS[2], ARGV[i + 6]) == 0 then table.insert(add, i) end
end
if redis.call('SCARD', KEYS[2]) + #add > tonumber(ARGV[3]) then return {-3} end
for _, i in ipairs(add) do
  if redis.call('EXISTS', KEYS[i]) == 1 then return {-4, ARGV[i + 6]} end
end
local res = {0}
for _, i in ipairs(add) do
  redis.call('SET', KEYS[i], ARGV[1], 'EX', ARGV[2])
  redis.call('SADD', KEYS[2], ARGV[i + 6])
  table.insert(res, ARGV[i + 6])
end
if isNew then
  redis.call('HSET', KEYS[1], 'userId', ARGV[4], 'showtimeId', ARGV[5], 'expiresAt', ARGV[6])
  redis.call('EXPIRE', KEYS[1], ARGV[7])
end
if redis.call('EXISTS', KEYS[2]) == 1 then
  local t = redis.call('TTL', KEYS[1])
  if t > 0 then redis.call('EXPIRE', KEYS[2], t) end
end
return res`;

// Nhả ghế khỏi lượt giữ – nguyên tử. Chỉ xóa khóa ghế nếu khóa vẫn thuộc lượt giữ này.
// KEYS: [hold, holdSeats, seat...]   ARGV: [value, userId, seatId...]
const HOLD_REMOVE_SCRIPT = `
if redis.call('EXISTS', KEYS[1]) == 0 then return {-1} end
if redis.call('HGET', KEYS[1], 'userId') ~= ARGV[2] then return {-5} end
if redis.call('HGET', KEYS[1], 'paying') == '1' then return {-2} end
local res = {0}
for i = 3, #KEYS do
  local sid = ARGV[i]
  if redis.call('SISMEMBER', KEYS[2], sid) == 1 then
    if redis.call('GET', KEYS[i]) == ARGV[1] then redis.call('DEL', KEYS[i]) end
    redis.call('SREM', KEYS[2], sid)
    table.insert(res, sid)
  end
end
if redis.call('SCARD', KEYS[2]) == 0 then redis.call('DEL', KEYS[1], KEYS[2]) end
return res`;

// "Đóng băng" lượt giữ khi bắt đầu thanh toán: đặt paying=1 và đọc danh sách ghế trong
// CÙNG một lệnh, nên không ai thêm/bớt ghế chen vào giữa lúc đọc và lúc tạo đơn.
// Gọi lại với cùng Idempotency-Key (gửi trùng thanh toán) vẫn được.
// KEYS: [hold, holdSeats]  ARGV: [userId, idemKey]
const HOLD_FREEZE_SCRIPT = `
if redis.call('EXISTS', KEYS[1]) == 0 then return {-1} end
if redis.call('HGET', KEYS[1], 'userId') ~= ARGV[1] then return {-5} end
if redis.call('HGET', KEYS[1], 'paying') == '1' and redis.call('HGET', KEYS[1], 'idemKey') ~= ARGV[2] then return {-2} end
redis.call('HSET', KEYS[1], 'paying', '1', 'idemKey', ARGV[2])
local res = {0}
for _, sid in ipairs(redis.call('SMEMBERS', KEYS[2])) do table.insert(res, sid) end
return res`;

// Chỉ xóa key nếu nó vẫn thuộc về đúng lượt giữ này (không nhả nhầm của người khác).
const RELEASE_SCRIPT = `
local n = 0
for i, key in ipairs(KEYS) do
  if redis.call('GET', key) == ARGV[1] then
    redis.call('DEL', key)
    n = n + 1
  end
end
return n`;

// Kiểm tra mọi ghế vẫn thuộc lượt giữ này, rồi gia hạn thêm ARGV[2] giây.
// Trả về 1 nếu hợp lệ, 0 nếu có ghế đã hết hạn hoặc bị người khác giữ.
const VERIFY_EXTEND_SCRIPT = `
for i, key in ipairs(KEYS) do
  if redis.call('GET', key) ~= ARGV[1] then return 0 end
end
for i, key in ipairs(KEYS) do
  local ttl = redis.call('TTL', key)
  if ttl < 0 then ttl = 0 end
  redis.call('EXPIRE', key, ttl + tonumber(ARGV[2]))
end
return 1`;

// Đánh dấu đã bán: bỏ TTL, giá trị SOLD.
const MARK_SOLD_SCRIPT = `
for i, key in ipairs(KEYS) do
  redis.call('SET', key, 'SOLD')
end
return 1`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const toIds = (arr) => arr.slice(1).map(Number);

function createSeatLock(redis) {
  redis.defineCommand('seatHold', { lua: HOLD_SCRIPT });
  redis.defineCommand('seatRelease', { lua: RELEASE_SCRIPT });
  redis.defineCommand('seatVerifyExtend', { lua: VERIFY_EXTEND_SCRIPT });
  redis.defineCommand('seatMarkSold', { lua: MARK_SOLD_SCRIPT });
  redis.defineCommand('holdAdd', { lua: HOLD_ADD_SCRIPT });
  redis.defineCommand('holdRemove', { lua: HOLD_REMOVE_SCRIPT });
  redis.defineCommand('holdFreeze', { lua: HOLD_FREEZE_SCRIPT });

  const keysOf = (showtimeId, seatIds) => seatIds.map((id) => seatKey(showtimeId, id));

  return {
    /** Giữ ghế AN TOÀN (nguyên tử). Trả về { ok, conflictSeatId } */
    async hold(showtimeId, seatIds, value, ttlSeconds) {
      const keys = keysOf(showtimeId, seatIds);
      const res = await redis.seatHold(keys.length, ...keys, value, ttlSeconds);
      return res === 0 ? { ok: true } : { ok: false, conflictSeatId: seatIds[res - 1] };
    },

    /**
     * Giữ ghế KHÔNG AN TOÀN – chỉ dùng để DEMO lỗi race condition khi "tắt khóa".
     * Kiểm tra (GET) rồi mới ghi (SET) bằng 2 bước tách rời: giữa 2 bước, server khác
     * vẫn kịp đọc thấy "trống" → hai người cùng giữ được một ghế.
     */
    async holdUnsafe(showtimeId, seatIds, value, ttlSeconds) {
      const keys = keysOf(showtimeId, seatIds);
      const current = await redis.mget(keys);
      const idx = current.findIndex((v) => v !== null);
      if (idx >= 0) return { ok: false, conflictSeatId: seatIds[idx] };
      await sleep(5 + Math.random() * 30); // mô phỏng thời gian xử lý (vd. gọi DB)
      const pipe = redis.pipeline();
      keys.forEach((k) => pipe.set(k, value, 'EX', ttlSeconds));
      await pipe.exec();
      return { ok: true };
    },

    /** S1: thêm ghế vào lượt giữ, nguyên tử. Trả về { code, added, conflictSeatId } */
    async holdAdd({ token, showtimeId, seatIds, value, ttl, max, userId, expiresAt, holdKeyTtl, isNew }) {
      const keys = [holdKey(token), holdSeatsKey(token), ...keysOf(showtimeId, seatIds)];
      const r = await redis.holdAdd(keys.length, ...keys, value, ttl, max, userId, showtimeId,
        expiresAt, holdKeyTtl, isNew ? '1' : '0', ...seatIds);
      if (r[0] === -4) return { code: -4, conflictSeatId: Number(r[1]) };
      return { code: r[0], added: r[0] === 0 ? toIds(r) : [] };
    },

    /** Nhả ghế khỏi lượt giữ, nguyên tử. Trả về { code, removed } */
    async holdRemove({ token, showtimeId, seatIds, value, userId }) {
      const keys = [holdKey(token), holdSeatsKey(token), ...keysOf(showtimeId, seatIds)];
      const r = await redis.holdRemove(keys.length, ...keys, value, userId, ...seatIds);
      return { code: r[0], removed: r[0] === 0 ? toIds(r) : [] };
    },

    /** Đóng băng lượt giữ để thanh toán. Trả về { code, seatIds } */
    async holdFreeze({ token, userId, idemKey }) {
      const r = await redis.holdFreeze(2, holdKey(token), holdSeatsKey(token), userId, idemKey);
      return { code: r[0], seatIds: r[0] === 0 ? toIds(r).sort((a, b) => a - b) : [] };
    },

    async release(showtimeId, seatIds, value) {
      const keys = keysOf(showtimeId, seatIds);
      return redis.seatRelease(keys.length, ...keys, value);
    },

    async verifyAndExtend(showtimeId, seatIds, value, extraSeconds) {
      const keys = keysOf(showtimeId, seatIds);
      return (await redis.seatVerifyExtend(keys.length, ...keys, value, extraSeconds)) === 1;
    },

    async markSold(showtimeId, seatIds) {
      const keys = keysOf(showtimeId, seatIds);
      return redis.seatMarkSold(keys.length, ...keys);
    },

    /** Đọc trạng thái nhiều ghế: Map seatId → null | 'SOLD' | "userId:holdToken" */
    async states(showtimeId, seatIds) {
      if (seatIds.length === 0) return new Map();
      const values = await redis.mget(keysOf(showtimeId, seatIds));
      return new Map(seatIds.map((id, i) => [id, values[i]]));
    },
  };
}

module.exports = { createSeatLock, seatKey, holdKey, holdSeatsKey, SOLD };
