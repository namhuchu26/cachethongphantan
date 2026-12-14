// KỊCH BẢN D7 – Redis master chết giữa lúc đang bán vé (giai đoạn 3, hạng mục 5: Sentinel).
//
//   node scenarios/d07-redis-failover.mjs
//
// 1. 6 khách liên tục giữ ghế / nhả ghế / thanh toán trên một suất 100 ghế.
// 2. docker stop master hiện tại. 3 Sentinel thấy master không trả lời 3 giây, đa số (2/3) đồng ý →
//    bầu một replica lên làm master. ioredis của mọi thành phần hỏi lại Sentinel và nối sang.
// 3. Đo: thời gian có master mới, số request lỗi, khoảng gián đoạn, độ trễ lớn nhất.
// 4. Sau failover: mua vé được, Expiry Listener vẫn nhận sự kiện hết hạn trên master mới,
//    không ghế nào có 2 vé, không đơn nào kẹt PENDING.
// 5. docker start master cũ → nó quay lại làm REPLICA của master mới (Sentinel tự cấu hình lại).
//
// Chạy hai lần liên tiếp sẽ thấy failover qua lại (redis-1 → redis-2 → …).
import assert from 'node:assert/strict';
import { api, ok, login, register, makeShowtime, hold, pay, docker, waitFor, waitBooking, sql, restartCount, topology, ADMIN, sleep } from '../tests/lib.mjs';

const say = (...a) => console.log('  ', ...a);
const admin = await login(ADMIN);
const stats = async () => ok(await api('/admin/stats', { token: admin }));
const topo = await topology(admin);
const BOOKING = topo.bookings;

const { value: master } = await waitFor(async () => (await stats()).infra?.redis?.master, { what: 'Sentinel báo master' });
const container = topo.redisContainer(master);
say(`Redis master hiện tại: ${master}`);
const restartsBefore = BOOKING.map(restartCount);
ok(await api('/admin/gateway', { method: 'PUT', token: admin, body: { mode: 'success', delayMs: 100 } }));

const layout = Array.from({ length: 10 }, () => 'SSSSSSSSSS');
const st = await makeShowtime(admin, 'D7', 300, layout);
const users = await Promise.all(Array.from({ length: 6 }, (_, i) => register(`d7-${i}`)));
const ids = st.seats.map((s) => s.id);

// ---------- Lưu lượng nền ----------
const ops = [];             // { t, status, ms }
const bookings = [];        // { token, id }
let running = true;
async function customer(u) {
  while (running) {
    const seat = ids[Math.floor(Math.random() * ids.length)];
    const t0 = Date.now();
    let r;
    try { r = await hold(u.token, st.id, [seat]); } catch { r = { status: 'network' }; }
    ops.push({ t: t0, status: r.status, ms: Date.now() - t0 });
    if (r.status === 201 && r.data.addedSeatIds.length) {
      if (Math.random() < 0.25) {
        const t1 = Date.now();
        let p;
        try { p = await pay(u.token, r.data.holdToken); } catch { p = { status: 'network' }; }
        ops.push({ t: t1, status: p.status, ms: Date.now() - t1 });
        if (p.status === 202) bookings.push({ token: u.token, id: p.data.id });
      } else {
        await api(`/holds/${r.data.holdToken}`, { method: 'DELETE', token: u.token }).catch(() => {});
      }
    }
    await sleep(150);       // dưới hạn mức 10 request/giây mỗi người
  }
}
const traffic = users.map(customer);

await sleep(4000);
const tStop = Date.now();
docker('stop', container);
say(`docker stop ${container} (lúc đang có ${users.length} khách thao tác)`);
const { value: newMaster, ms: failoverMs } = await waitFor(async () => {
  const m = (await stats().catch(() => null))?.infra?.redis?.master;
  return m && m !== master ? m : null;
}, { timeoutMs: 30000, everyMs: 250, what: 'Sentinel bầu master mới' });
say(`Sentinel bầu ${newMaster} làm master mới sau ${(failoverMs / 1000).toFixed(1)} giây`);
await sleep(8000);
running = false;
await Promise.all(traffic);

const errors = ops.filter((o) => o.status === 'network' || o.status >= 500);
const during = ops.filter((o) => o.t >= tStop - 500);
say(`tổng ${ops.length} request; lỗi (5xx/mạng): ${errors.length}` +
  (errors.length ? ` trong khoảng ${((errors[0].t - tStop) / 1000).toFixed(1)}–${((errors.at(-1).t - tStop) / 1000).toFixed(1)} giây sau khi tắt master` : ''));
say(`độ trễ lớn nhất sau khi tắt master: ${Math.max(...during.map((o) => o.ms))} ms; mã trả về: ${JSON.stringify(ops.reduce((m, o) => ({ ...m, [o.status]: (m[o.status] || 0) + 1 }), {}))}`);

// ---------- Sau failover ----------
const buyer = await register('d7-sau');
const free = (await api(`/showtimes/${st.id}/seats`, { token: buyer.token })).data.seats.find((s) => s.status === 'free');
const h = ok(await hold(buyer.token, st.id, [free.id]), 201);
const b = ok(await pay(buyer.token, h.holdToken), 202);
assert.equal((await waitBooking(buyer.token, b.id)).status, 'PAID');
say('sau failover: giữ ghế + thanh toán → PAID');

const results = await Promise.all(bookings.map((x) => waitBooking(x.token, x.id, { timeoutMs: 60000 })));
const byStatus = results.reduce((m, x) => ({ ...m, [x.status]: (m[x.status] || 0) + 1 }), {});
say(`${bookings.length} đơn tạo trong lúc chạy: ${JSON.stringify(byStatus)} – không đơn nào kẹt PENDING`);
const dup = Number(sql(`SELECT count(*) FROM (SELECT seat_id FROM tickets WHERE showtime_id = ${st.id} AND status = 'VALID' GROUP BY seat_id HAVING count(*) > 1) d`));
say(`ghế có 2 vé hiệu lực trong database: ${dup}`);
assert.equal(dup, 0);

// Expiry Listener vẫn nhận sự kiện hết hạn từ master mới
const ttlBefore = (await stats()).settings.holdTtl;
ok(await api('/admin/hold-ttl', { method: 'PUT', token: admin, body: { seconds: 10 } }));
const since = new Date().toISOString();
const free2 = (await api(`/showtimes/${st.id}/seats`, { token: buyer.token })).data.seats.find((s) => s.status === 'free');
ok(await hold(buyer.token, st.id, [free2.id]), 201);
const { ms: expMs } = await waitFor(() => topo.listeners.some((l) =>
  docker('logs', '--since', since, l).includes(`[expired] suất ${st.id}`)), { timeoutMs: 25000, what: 'sự kiện hết hạn trên master mới' });
say(`Expiry Listener nhận sự kiện hết hạn trên master mới (sau ${(expMs / 1000).toFixed(0)} giây chờ ghế hết hạn)`);
await api('/admin/hold-ttl', { method: 'PUT', token: admin, body: { seconds: ttlBefore } });

// Master cũ quay lại → thành replica
docker('start', container);
const { ms: backMs } = await waitFor(async () => (await stats()).infra.redis.nodes
  .some((n) => n.host === master && n.role === 'replica' && n.alive), { timeoutMs: 40000, what: `${master} quay lại làm replica` });
say(`docker start ${container} → quay lại làm REPLICA của ${newMaster} sau ${(backMs / 1000).toFixed(1)} giây`);

const restartsAfter = BOOKING.map(restartCount);
assert.deepEqual(restartsAfter, restartsBefore, 'Booking Server không bị khởi động lại');
say('không bản Booking nào bị Docker khởi động lại');
await api(`/admin/showtimes/${st.id}/cancel`, { method: 'POST', token: admin });
await api('/admin/gateway', { method: 'PUT', token: admin, body: { mode: 'auto', delayMs: 800, hangMs: 30000 } });
console.log(`   ✅ Redis master chết: ${newMaster} lên thay sau ${(failoverMs / 1000).toFixed(1)} giây, ${errors.length} request lỗi, không bán trùng, không mất đơn.`);
console.log('\nD7: xong.');
