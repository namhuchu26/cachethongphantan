// Kiểm thử khóa ghế với Redis thật.
// Giai đoạn 3: Redis là cụm Sentinel nằm trong mạng Docker, nên test chạy TRONG container Booking
// (nối qua Sentinel y như ứng dụng):   docker compose exec booking-1 npm test   (hoặc npm run test:unit)
const test = require('node:test');
const assert = require('node:assert');
const Redis = require('ioredis');
const { createSeatLock, seatKey, holdKey, holdSeatsKey, fenceKey } = require('../src/services/seatLock');
const { redisArgs } = require('../src/infra/redisOptions');

const newClient = () => new Redis(...redisArgs());
const redis = newClient();
const lock = createSeatLock(redis);
const ST = 9999; // suất chiếu giả, không đụng dữ liệu thật

async function clean() {
  const keys = [...await redis.keys(`seat:${ST}:*`), ...await redis.keys('hold:test-*'),
    ...await redis.keys(`userhold:${ST}:*`), ...await redis.keys(`fence:${ST}:*`)];
  if (keys.length) await redis.del(...keys);
}

test.beforeEach(clean);
test.after(async () => { await clean(); redis.disconnect(); });

const addArgs = (token, seatIds, isNew, extra = {}) => ({
  token, showtimeId: ST, seatIds, value: `an:${token}`, holdTtl: 60, max: 8, userId: 'an',
  holdKeyTtl: 300, isNew, ...extra,
});

test('S1: 20 request thêm ghế song song vào CÙNG một lượt giữ – không mất ghế nào', async () => {
  const token = 'test-s1';
  assert.equal((await lock.holdAdd(addArgs(token, [1], true))).code, 0);
  // 20 request tranh nhau thêm ghế 2..21, giới hạn 8 ghế/lượt → đúng 7 request thành công
  const results = await Promise.all(Array.from({ length: 20 }, (_, i) => lock.holdAdd(addArgs(token, [i + 2], false))));
  assert.equal(results.filter((r) => r.code === 0).length, 7);
  assert.equal(results.filter((r) => r.code === -3).length, 13); // quá 8 ghế
  const members = (await redis.smembers(holdSeatsKey(token))).map(Number);
  assert.equal(members.length, 8);
  // Mọi ghế trong danh sách đều đang bị khóa bởi đúng lượt giữ này, và ngược lại
  const locked = [];
  for (let s = 1; s <= 21; s++) if (await redis.get(seatKey(ST, s)) === `an:${token}`) locked.push(s);
  assert.deepEqual(locked.sort((a, b) => a - b), members.sort((a, b) => a - b));
});

test('holdAdd: lượt giữ của người khác bị từ chối, ghế có người giữ báo đúng ghế', async () => {
  await lock.holdAdd(addArgs('test-a', [30], true));
  const r1 = await lock.holdAdd(addArgs('test-a', [31], false, { userId: 'binh', value: 'binh:test-a' }));
  assert.equal(r1.code, -5);
  await lock.holdAdd(addArgs('test-b', [32], true, { userId: 'binh', value: 'binh:test-b' }));
  const r2 = await lock.holdAdd(addArgs('test-a', [32], false));
  assert.equal(r2.code, -4);
  assert.equal(r2.conflictSeatId, 32);
});

test('holdFreeze: đóng băng khi thanh toán – không thêm/bớt ghế được nữa', async () => {
  await lock.holdAdd(addArgs('test-f', [40, 41], true));
  const f = await lock.holdFreeze({ token: 'test-f', userId: 'an', idemKey: 'k1' });
  assert.equal(f.code, 0);
  assert.deepEqual(f.seatIds, [40, 41]);
  assert.equal(f.fences.length, 2);                          // kèm fencing token của từng ghế
  assert.ok(f.fences.every((t) => t > 0));
  assert.equal((await lock.holdAdd(addArgs('test-f', [42], false))).code, -2);
  assert.equal((await lock.holdRemove({ token: 'test-f', showtimeId: ST, seatIds: [40], value: 'an:test-f', userId: 'an' })).code, -2);
  // Gửi trùng thanh toán cùng Idempotency-Key vẫn được, key khác thì không
  assert.equal((await lock.holdFreeze({ token: 'test-f', userId: 'an', idemKey: 'k1' })).code, 0);
  assert.equal((await lock.holdFreeze({ token: 'test-f', userId: 'an', idemKey: 'k2' })).code, -2);
});

test('holdRemove: nhả ghế cuối cùng thì xóa luôn lượt giữ', async () => {
  await lock.holdAdd(addArgs('test-r', [50], true));
  const r = await lock.holdRemove({ token: 'test-r', showtimeId: ST, seatIds: [50], value: 'an:test-r', userId: 'an' });
  assert.deepEqual(r.removed, [50]);
  assert.equal(await redis.exists(seatKey(ST, 50)), 0);
  assert.equal(await redis.exists(holdKey('test-r')), 0);
});


test('giữ ghế trống thành công và có TTL', async () => {
  const r = await lock.hold(ST, [1, 2], 'an:t1', 60);
  assert.equal(r.ok, true);
  assert.equal(await redis.get(seatKey(ST, 1)), 'an:t1');
  const ttl = await redis.ttl(seatKey(ST, 1));
  assert.ok(ttl > 0 && ttl <= 60);
});

test('ghế đã có người giữ thì người sau bị từ chối', async () => {
  await lock.hold(ST, [5], 'an:t1', 60);
  const r = await lock.hold(ST, [5], 'binh:t2', 60);
  assert.equal(r.ok, false);
  assert.equal(r.conflictSeatId, 5);
});

test('giữ nhiều ghế là nguyên tử: trùng 1 ghế thì không giữ ghế nào', async () => {
  await lock.hold(ST, [3], 'an:t1', 60);
  const r = await lock.hold(ST, [1, 2, 3], 'binh:t2', 60);
  assert.equal(r.ok, false);
  assert.equal(await redis.exists(seatKey(ST, 1)), 0);
  assert.equal(await redis.exists(seatKey(ST, 2)), 0);
});

test('nhả ghế sai token không xóa được khóa của người khác', async () => {
  await lock.hold(ST, [7], 'an:t1', 60);
  assert.equal(await lock.release(ST, [7], 'binh:t2'), 0);
  assert.equal(await redis.get(seatKey(ST, 7)), 'an:t1');
  assert.equal(await lock.release(ST, [7], 'an:t1'), 1);
  assert.equal(await redis.exists(seatKey(ST, 7)), 0);
});

test('verifyAndExtend chỉ gia hạn khi ghế còn thuộc lượt giữ', async () => {
  await lock.hold(ST, [8], 'an:t1', 30);
  assert.equal(await lock.verifyAndExtend(ST, [8], 'an:t1', 100), true);
  assert.ok((await redis.ttl(seatKey(ST, 8))) > 100);
  assert.equal(await lock.verifyAndExtend(ST, [8], 'binh:t2', 100), false);
});

test('ghế đã bán (SOLD) không bao giờ giữ được nữa', async () => {
  await lock.hold(ST, [9], 'an:t1', 30);
  await lock.markSold(ST, [9]);
  assert.equal(await redis.ttl(seatKey(ST, 9)), -1); // không còn TTL
  assert.equal((await lock.hold(ST, [9], 'binh:t2', 30)).ok, false);
});

test('BẬT khóa: 50 người tranh 1 ghế cùng lúc → đúng 1 người thắng', async () => {
  const results = await Promise.all(
    Array.from({ length: 50 }, (_, i) => lock.hold(ST, [42], `u${i}:t${i}`, 60)));
  assert.equal(results.filter((r) => r.ok).length, 1);
});

test('TẮT khóa (holdUnsafe): race condition cho phép nhiều người cùng thắng', async () => {
  // Dùng nhiều kết nối như nhiều server thật
  const clients = Array.from({ length: 10 }, newClient);
  const locks = clients.map((c) => createSeatLock(c));
  const results = await Promise.all(locks.map((l, i) => l.holdUnsafe(ST, [43], `u${i}:t${i}`, 60)));
  clients.forEach((c) => c.disconnect());
  const winners = results.filter((r) => r.ok).length;
  console.log(`  holdUnsafe: ${winners}/10 người cùng "giữ được" ghế 43`);
  assert.ok(winners > 1, 'mong đợi có race condition khi tắt khóa');
});

// ---------------- Giai đoạn 2 ----------------

test('Hạng mục 4: thời điểm hết hạn tính bằng giờ Redis, ghế thêm sau hết hạn CÙNG lúc', async () => {
  const r1 = await lock.holdAdd(addArgs('test-clock', [60], true));
  const [sec, usec] = await redis.time();
  const redisNow = Number(sec) * 1000 + Math.floor(Number(usec) / 1000);
  assert.ok(Math.abs(r1.expiresAt - (redisNow + 60000)) < 1000, 'hết hạn = giờ Redis + 60 giây');
  await new Promise((r) => setTimeout(r, 1100));
  const r2 = await lock.holdAdd(addArgs('test-clock', [61], false));
  assert.equal(r2.expiresAt, r1.expiresAt);                  // không bị "gia hạn" khi thêm ghế
  assert.ok(Math.abs((await redis.ttl(seatKey(ST, 61))) - (await redis.ttl(seatKey(ST, 60)))) <= 1);
});

test('Hạng mục 2: một người chỉ có MỘT lượt giữ mở cho mỗi suất → lượt mới bị chỉ về lượt cũ', async () => {
  assert.equal((await lock.holdAdd(addArgs('test-u1', [70], true))).code, 0);
  const r = await lock.holdAdd(addArgs('test-u2', [71], true, { value: 'an:test-u2' }));
  assert.equal(r.code, -6);
  assert.equal(r.existingToken, 'test-u1');
  assert.equal(await redis.exists(seatKey(ST, 71)), 0);      // chưa khóa gì
  // Người khác thì vẫn mở lượt giữ riêng được
  assert.equal((await lock.holdAdd(addArgs('test-u3', [72], true, { userId: 'binh', value: 'binh:test-u3' }))).code, 0);
  // Lượt giữ cũ đang thanh toán → được mở lượt mới
  await lock.holdFreeze({ token: 'test-u1', userId: 'an', idemKey: 'k' });
  assert.equal((await lock.holdAdd(addArgs('test-u4', [73], true, { value: 'an:test-u4' }))).code, 0);
});

test('Hạng mục 3: fencing token tăng dần – người giữ sau luôn có token lớn hơn người giữ trước', async () => {
  const r1 = await lock.holdAdd(addArgs('test-fa', [80], true, { holdTtl: 1 }));
  const t1 = r1.fences[80];
  await redis.del(seatKey(ST, 80));                           // giả lập khóa của An hết hạn
  const r2 = await lock.holdAdd(addArgs('test-fb', [80], true, { userId: 'binh', value: 'binh:test-fb' }));
  const t2 = r2.fences[80];
  assert.ok(t2 > t1, `token mới ${t2} phải lớn hơn token cũ ${t1}`);
  // Token không nhỏ hơn "giây hiện tại × 1000" → vẫn tăng kể cả khi Redis mất bộ đếm (failover)
  await redis.del(fenceKey(ST, 80));
  const [t3] = await lock.nextFences(ST, [80]);
  assert.ok(Number(t3) >= Math.floor(Date.now() / 1000 - 5) * 1000);
});

test('Hạng mục 3: ghim khóa – chỉ ghim được khi ghế còn thuộc đơn; đã ghim thì không ai giữ được', async () => {
  await lock.holdAdd(addArgs('test-p', [90, 91], true));
  assert.deepEqual(await lock.pin(ST, [90, 91], 'an:test-p', 'test-p', 60), { ok: true });
  assert.equal(await redis.get(seatKey(ST, 90)), 'PAYING:test-p');
  // Ghim lại (job giao lại) vẫn được
  assert.equal((await lock.pin(ST, [90, 91], 'an:test-p', 'test-p', 60)).ok, true);
  // Người khác không giữ được ghế đã ghim
  const b = await lock.holdAdd(addArgs('test-q', [90], true, { userId: 'binh', value: 'binh:test-q' }));
  assert.equal(b.code, -4);
  // Khóa đã sang tay người khác → ghim thất bại, KHÔNG đổi gì
  await redis.set(seatKey(ST, 92), 'binh:test-q', 'EX', 60);
  const r = await lock.pin(ST, [93, 92], 'an:test-x', 'test-x', 60);
  assert.deepEqual(r, { ok: false, conflictSeatId: 92 });
  assert.equal(await redis.get(seatKey(ST, 92)), 'binh:test-q');
  assert.equal(await redis.exists(seatKey(ST, 93)), 0);
});
