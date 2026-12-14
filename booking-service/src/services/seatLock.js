// KHÓA GHẾ PHÂN TÁN – trái tim của đề tài.
//
// Mỗi ghế của một suất chiếu là một key trên Redis:
//   seat:{showtimeId}:{seatId} = "{userId}:{holdToken}"  (có TTL)  → đang giữ
//   seat:{showtimeId}:{seatId} = "SOLD"                   (không TTL) → đã bán
//   không có key                                                     → trống
//
// Mỗi lượt giữ (giống giỏ hàng) gồm các key:
//   hold:{token}           hash: userId, showtimeId, expiresAt, paying, idemKey, f{seatId} (fencing token)
//   hold:{token}:seats     set : các seatId thuộc lượt giữ
//   userhold:{showtimeId}:{userId} = token   → mỗi người chỉ có MỘT lượt giữ đang mở cho mỗi suất (hạng mục 2)
//   fence:{showtimeId}:{seatId}              → bộ đếm fencing token của ghế, chỉ tăng (hạng mục 3)
//   expiry:known  set "{showtimeId}:{seatId}" → ghế từng bị khóa, Expiry Listener dùng để quét đối chiếu
//
// Các thao tác được viết bằng Lua: Redis chạy nguyên cả script như MỘT lệnh,
// nên không bản Booking nào chen vào giữa được (loại trừ tương hỗ).
//
// S1: trước đây danh sách ghế của lượt giữ là chuỗi JSON, được đọc – sửa – ghi lại ở
// Booking Server. Hai request thêm ghế cùng lúc (2 tab, 2 bản Booking) thì request ghi
// sau đè mất ghế của request ghi trước → ghế bị khóa nhưng không nằm trong đơn.
// Nay "khóa ghế + cập nhật danh sách" nằm trong CÙNG một script Lua (HOLD_ADD).
//
// Hạng mục 4 – đồng hồ chung: thời điểm hết hạn của lượt giữ tính bằng lệnh TIME của Redis
// ngay trong script, không dùng đồng hồ của bản Booking nào.

const SOLD = 'SOLD';
const PAYING_PREFIX = 'PAYING:'; // giá trị khóa khi Worker đã "ghim" ghế để thanh toán (hạng mục 3)

const seatKey = (showtimeId, seatId) => `seat:${showtimeId}:${seatId}`;
const holdKey = (token) => `hold:${token}`;
const holdSeatsKey = (token) => `hold:${token}:seats`;
const userHoldKey = (showtimeId, userId) => `userhold:${showtimeId}:${userId}`;
const fenceKey = (showtimeId, seatId) => `fence:${showtimeId}:${seatId}`;

// Sinh fencing token cho một ghế (dùng chung trong các script bên dưới).
// token = max(bộ đếm + 1, giây hiện tại của Redis × 1000). Phần "giây × 1000" giúp token vẫn
// tăng kể cả khi Redis mất bộ đếm (failover sang replica chưa kịp nhận – giai đoạn 3),
// miễn là mỗi ghế có dưới 1.000 lượt giữ mỗi giây.
const LUA_NEXT_FENCE = `
local function nextFence(fk, nowSec)
  local f = redis.call('INCR', fk)
  local floor = nowSec * 1000
  if f < floor then f = floor; redis.call('SET', fk, f) end
  return f
end`;

// Giữ TẤT CẢ ghế hoặc KHÔNG giữ ghế nào. Trả về 0 nếu thành công,
// ngược lại trả về vị trí (1-based) của ghế đầu tiên đã có người giữ/đã bán.
// (Bản đơn giản, chỉ dùng trong unit test để minh họa nguyên tử.)
const HOLD_SCRIPT = `
for i, key in ipairs(KEYS) do
  if redis.call('EXISTS', key) == 1 then return i end
end
for i, key in ipairs(KEYS) do
  redis.call('SET', key, ARGV[1], 'EX', ARGV[2])
end
return 0`;

// Thêm ghế vào lượt giữ (mới hoặc đang có) – nguyên tử.
// KEYS: [hold, holdSeats, userHold, seat...]
// ARGV: [value, holdTtlSec, max, userId, showtimeId, holdKeyTtl, isNew, minRemainMs, seatId...]
// Trả về {0, expiresAt, nowMs, seatId1, fence1, seatId2, fence2...} hoặc mã lỗi:
//   -1 lượt giữ không còn, -2 đang thanh toán, -3 quá số ghế, {-4, seatId} ghế đã có người,
//   -5 lượt giữ của người khác / suất khác, {-6, token} người này đã có lượt giữ đang mở cho suất này,
//   -7 lượt giữ sắp hết hạn (nên tạo lượt mới).
const HOLD_ADD_SCRIPT = `${LUA_NEXT_FENCE}
local t = redis.call('TIME')
local nowSec = tonumber(t[1])
local now = nowSec * 1000 + math.floor(tonumber(t[2]) / 1000)
local isNew = ARGV[7] == '1'
local minRemain = tonumber(ARGV[8])
local expiresAt
if isNew then
  local cur = redis.call('GET', KEYS[3])
  if cur then
    local h = 'hold:' .. cur
    if redis.call('HGET', h, 'paying') ~= '1' then
      local exp = tonumber(redis.call('HGET', h, 'expiresAt') or '0')
      if exp - now > minRemain then return {-6, cur} end
    end
  end
  expiresAt = now + tonumber(ARGV[2]) * 1000
else
  if redis.call('EXISTS', KEYS[1]) == 0 then return {-1} end
  if redis.call('HGET', KEYS[1], 'userId') ~= ARGV[4] then return {-5} end
  if redis.call('HGET', KEYS[1], 'showtimeId') ~= ARGV[5] then return {-5} end
  if redis.call('HGET', KEYS[1], 'paying') == '1' then return {-2} end
  expiresAt = tonumber(redis.call('HGET', KEYS[1], 'expiresAt'))
  if expiresAt - now < minRemain then return {-7} end
end
local ttl = math.ceil((expiresAt - now) / 1000)
if ttl < 1 then ttl = 1 end
local add = {}
for i = 4, #KEYS do
  if redis.call('SISMEMBER', KEYS[2], ARGV[i + 5]) == 0 then table.insert(add, i) end
end
if redis.call('SCARD', KEYS[2]) + #add > tonumber(ARGV[3]) then return {-3} end
for _, i in ipairs(add) do
  if redis.call('EXISTS', KEYS[i]) == 1 then return {-4, ARGV[i + 5]} end
end
if isNew then
  redis.call('HSET', KEYS[1], 'userId', ARGV[4], 'showtimeId', ARGV[5], 'expiresAt', expiresAt)
  redis.call('EXPIRE', KEYS[1], ARGV[6])
  redis.call('SET', KEYS[3], string.sub(KEYS[1], 6), 'EX', ARGV[6])
end
local res = {0, expiresAt, now}
for _, i in ipairs(add) do
  local sid = ARGV[i + 5]
  redis.call('SET', KEYS[i], ARGV[1], 'EX', ttl)
  redis.call('SADD', KEYS[2], sid)
  local f = nextFence('fence:' .. ARGV[5] .. ':' .. sid, nowSec)
  redis.call('HSET', KEYS[1], 'f' .. sid, f)
  redis.call('SADD', 'expiry:known', ARGV[5] .. ':' .. sid)   -- để Expiry Listener quét đối chiếu (hạng mục 4)
  table.insert(res, sid)
  table.insert(res, f)
end
if redis.call('EXISTS', KEYS[2]) == 1 then
  local k = redis.call('TTL', KEYS[1])
  if k > 0 then redis.call('EXPIRE', KEYS[2], k) end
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
    if redis.call('GET', KEYS[i]) == ARGV[1] then
      redis.call('DEL', KEYS[i])
      redis.call('SREM', 'expiry:known', string.sub(KEYS[i], 6))  -- đã tự báo "ghế trống"
    end
    redis.call('SREM', KEYS[2], sid)
    redis.call('HDEL', KEYS[1], 'f' .. sid)
    table.insert(res, sid)
  end
end
if redis.call('SCARD', KEYS[2]) == 0 then redis.call('DEL', KEYS[1], KEYS[2]) end
return res`;

// "Đóng băng" lượt giữ khi bắt đầu thanh toán: đặt paying=1 và đọc danh sách ghế trong
// CÙNG một lệnh, nên không ai thêm/bớt ghế chen vào giữa lúc đọc và lúc tạo đơn.
// Gọi lại với cùng Idempotency-Key (gửi trùng thanh toán) vẫn được.
// KEYS: [hold, holdSeats]  ARGV: [userId, idemKey]   Trả về {0, seatId1, fence1, seatId2, fence2...}
const HOLD_FREEZE_SCRIPT = `
if redis.call('EXISTS', KEYS[1]) == 0 then return {-1} end
if redis.call('HGET', KEYS[1], 'userId') ~= ARGV[1] then return {-5} end
if redis.call('HGET', KEYS[1], 'paying') == '1' and redis.call('HGET', KEYS[1], 'idemKey') ~= ARGV[2] then return {-2} end
redis.call('HSET', KEYS[1], 'paying', '1', 'idemKey', ARGV[2])
local res = {0}
for _, sid in ipairs(redis.call('SMEMBERS', KEYS[2])) do
  table.insert(res, sid)
  table.insert(res, redis.call('HGET', KEYS[1], 'f' .. sid) or '0')
end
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

// Hạng mục 3 – GHIM khóa trước khi trừ tiền (Payment Worker có bản sao y hệt trong worker.js).
// KEYS: seat keys  ARGV: [giá trị lượt giữ, giá trị đã ghim "PAYING:{token}", ttl]
// Ghế phải đang thuộc lượt giữ, đã bị chính đơn này ghim, hoặc hết hạn mà chưa ai giữ lại.
// Trả về 0 nếu ghim được, ngược lại vị trí (1-based) của ghế đã sang tay người khác.
const PIN_SCRIPT = `
for i, key in ipairs(KEYS) do
  local v = redis.call('GET', key)
  if v and v ~= ARGV[1] and v ~= ARGV[2] then return i end
end
for i, key in ipairs(KEYS) do redis.call('SET', key, ARGV[2], 'EX', ARGV[3]) end
return 0`;

// Sinh fencing token cho nhiều ghế (KEYS = fence keys). Trả về mảng token cùng thứ tự.
const NEXT_FENCES_SCRIPT = `${LUA_NEXT_FENCE}
local nowSec = tonumber(redis.call('TIME')[1])
local out = {}
for i, key in ipairs(KEYS) do table.insert(out, nextFence(key, nowSec)) end
return out`;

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
  redis.defineCommand('nextFences', { lua: NEXT_FENCES_SCRIPT });
  redis.defineCommand('seatPin', { lua: PIN_SCRIPT });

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

    /**
     * S1: thêm ghế vào lượt giữ (mới nếu isNew), nguyên tử.
     * Trả về { code, added, fences, expiresAt, nowMs, conflictSeatId, existingToken }
     */
    async holdAdd({ token, showtimeId, seatIds, value, holdTtl, max, userId, holdKeyTtl, isNew, minRemainMs = 2000 }) {
      const keys = [holdKey(token), holdSeatsKey(token), userHoldKey(showtimeId, userId), ...keysOf(showtimeId, seatIds)];
      const r = await redis.holdAdd(keys.length, ...keys, value, holdTtl, max, userId, showtimeId,
        holdKeyTtl, isNew ? '1' : '0', minRemainMs, ...seatIds);
      if (r[0] === -4) return { code: -4, conflictSeatId: Number(r[1]) };
      if (r[0] === -6) return { code: -6, existingToken: String(r[1]) };
      if (r[0] !== 0) return { code: r[0], added: [] };
      const added = [];
      const fences = {};
      for (let i = 3; i < r.length; i += 2) {
        added.push(Number(r[i]));
        fences[Number(r[i])] = Number(r[i + 1]);
      }
      return { code: 0, expiresAt: Number(r[1]), nowMs: Number(r[2]), added, fences };
    },

    /** Nhả ghế khỏi lượt giữ, nguyên tử. Trả về { code, removed } */
    async holdRemove({ token, showtimeId, seatIds, value, userId }) {
      const keys = [holdKey(token), holdSeatsKey(token), ...keysOf(showtimeId, seatIds)];
      const r = await redis.holdRemove(keys.length, ...keys, value, userId, ...seatIds);
      return { code: r[0], removed: r[0] === 0 ? toIds(r) : [] };
    },

    /** Đóng băng lượt giữ để thanh toán. Trả về { code, seatIds, fences } (fences cùng thứ tự seatIds) */
    async holdFreeze({ token, userId, idemKey }) {
      const r = await redis.holdFreeze(2, holdKey(token), holdSeatsKey(token), userId, idemKey);
      if (r[0] !== 0) return { code: r[0], seatIds: [], fences: [] };
      const pairs = [];
      for (let i = 1; i < r.length; i += 2) pairs.push([Number(r[i]), Number(r[i + 1])]);
      pairs.sort((a, b) => a[0] - b[0]);
      return { code: 0, seatIds: pairs.map((p) => p[0]), fences: pairs.map((p) => p[1]) };
    },

    /** Lấy fencing token mới cho ghế (dùng khi TẮT khóa – đường không an toàn để demo) */
    async nextFences(showtimeId, seatIds) {
      return redis.nextFences(seatIds.length, ...seatIds.map((id) => fenceKey(showtimeId, id)));
    },

    async release(showtimeId, seatIds, value) {
      const keys = keysOf(showtimeId, seatIds);
      return redis.seatRelease(keys.length, ...keys, value);
    },

    async verifyAndExtend(showtimeId, seatIds, value, extraSeconds) {
      const keys = keysOf(showtimeId, seatIds);
      return (await redis.seatVerifyExtend(keys.length, ...keys, value, extraSeconds)) === 1;
    },

    /** Ghim khóa cho thanh toán. Trả về { ok, conflictSeatId } */
    async pin(showtimeId, seatIds, holdValue, holdToken, ttlSeconds) {
      const keys = keysOf(showtimeId, seatIds);
      const r = await redis.seatPin(keys.length, ...keys, holdValue, `${PAYING_PREFIX}${holdToken}`, ttlSeconds);
      return r === 0 ? { ok: true } : { ok: false, conflictSeatId: seatIds[r - 1] };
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

module.exports = {
  createSeatLock, seatKey, holdKey, holdSeatsKey, userHoldKey, fenceKey, SOLD, PAYING_PREFIX,
};
