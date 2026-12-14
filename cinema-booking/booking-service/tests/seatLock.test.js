// Kiểm thử khóa ghế với Redis thật (Redis của docker compose, cổng 6380 trên máy).
// Chạy trên máy:  cd booking-service && npm ci && npm test
const test = require('node:test');
const assert = require('node:assert');
const Redis = require('ioredis');
const { createSeatLock, seatKey, holdKey, holdSeatsKey } = require('../src/services/seatLock');

const redis = new Redis(process.env.REDIS_URL || 'redis://localhost:6380');
const lock = createSeatLock(redis);
const ST = 9999; // suất chiếu giả, không đụng dữ liệu thật

async function clean() {
  const keys = [...await redis.keys(`seat:${ST}:*`), ...await redis.keys('hold:test-*')];
  if (keys.length) await redis.del(...keys);
}

test.beforeEach(clean);
test.after(async () => { await clean(); redis.disconnect(); });

const addArgs = (token, seatIds, isNew, extra = {}) => ({
  token, showtimeId: ST, seatIds, value: `an:${token}`, ttl: 60, max: 8, userId: 'an',
  expiresAt: Date.now() + 60000, holdKeyTtl: 300, isNew, ...extra,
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
  await lock.holdAdd(addArgs('test-b', [32], true));
  const r2 = await lock.holdAdd(addArgs('test-a', [32], false));
  assert.equal(r2.code, -4);
  assert.equal(r2.conflictSeatId, 32);
});

test('holdFreeze: đóng băng khi thanh toán – không thêm/bớt ghế được nữa', async () => {
  await lock.holdAdd(addArgs('test-f', [40, 41], true));
  const f = await lock.holdFreeze({ token: 'test-f', userId: 'an', idemKey: 'k1' });
  assert.equal(f.code, 0);
  assert.deepEqual(f.seatIds, [40, 41]);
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
  const clients = Array.from({ length: 10 }, () => new Redis(process.env.REDIS_URL || 'redis://localhost:6380'));
  const locks = clients.map((c) => createSeatLock(c));
  const results = await Promise.all(locks.map((l, i) => l.holdUnsafe(ST, [43], `u${i}:t${i}`, 60)));
  clients.forEach((c) => c.disconnect());
  const winners = results.filter((r) => r.ok).length;
  console.log(`  holdUnsafe: ${winners}/10 người cùng "giữ được" ghế 43`);
  assert.ok(winners > 1, 'mong đợi có race condition khi tắt khóa');
});
