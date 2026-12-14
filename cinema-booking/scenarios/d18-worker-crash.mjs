// KỊCH BẢN D18 – Payment Worker chết GIỮA LÚC đang xử lý một đơn (hạng mục 4: 2 worker).
//
//   node scenarios/d18-worker-crash.mjs
//
// Cổng thanh toán được đặt chậm 6 giây. An thanh toán → một worker nhận job, gọi cổng trừ tiền →
// trong lúc chờ, docker kill worker đó. Job chưa ACK → RabbitMQ giao lại cho worker còn lại →
// worker này gửi lại lệnh trừ tiền CÙNG idempotency key → cổng trả kết quả cũ, không trừ lần 2
// → đơn PAID. Kiểm tra: đúng 1 lệnh trừ tiền ở cổng.
import assert from 'node:assert/strict';
import { api, ok, login, register, makeShowtime, hold, pay, waitBooking, docker, waitFor, topology, ADMIN } from '../tests/lib.mjs';

const say = (...a) => console.log('  ', ...a);
const admin = await login(ADMIN);
const WORKERS = (await topology(admin)).workers;
ok(await api('/admin/gateway', { method: 'PUT', token: admin, body: { mode: 'success', delayMs: 6000 } }));
const an = await register('d18-an');
const st = await makeShowtime(admin, 'D18');
let victim;
try {
  const h = ok(await hold(an.token, st.id, [st.seatId('A2'), st.seatId('A3')]), 201);
  const since = new Date(Date.now() - 1000).toISOString();
  const b = ok(await pay(an.token, h.holdToken), 202);
  say(`An thanh toán → đơn ${b.id.slice(0, 8)}`);
  ({ value: victim } = await waitFor(async () => WORKERS.find((w) =>
    docker('logs', '--since', since, w).includes(`[START] booking ${b.id}`)), { timeoutMs: 10000, everyMs: 200, what: 'worker nhận job' }));
  say(`${victim} đang xử lý (đang chờ cổng thanh toán) → docker kill ${victim}`);
  docker('kill', victim);
  const paid = await waitBooking(an.token, b.id, { timeoutMs: 40000 });
  const other = WORKERS.find((w) => w !== victim && docker('logs', '--since', since, w).includes(b.id));
  say(`đơn → ${paid.status}; ${other} log: ${docker('logs', '--since', since, other).split('\n').filter((l) => l.includes(b.id)).map((l) => l.replace(/^\S+ /, '')).join(' | ')}`);
  const charges = ok(await api('/admin/gateway/transactions', { token: admin }))
    .filter((t) => t.type === 'charge' && t.idempotencyKey === `charge-${b.id}`);
  say(`số lệnh trừ tiền ở cổng cho đơn này: ${charges.length}`);
  assert.equal(paid.status, 'PAID');
  assert.equal(charges.length, 1);
  console.log('   ✅ Worker chết giữa chừng: job được giao lại cho bản còn lại, khách vẫn nhận vé, không bị trừ tiền 2 lần.');
} finally {
  if (victim) docker('start', victim);
  await api('/admin/gateway', { method: 'PUT', token: admin, body: { mode: 'auto', delayMs: 800, hangMs: 30000 } });
  await api(`/admin/showtimes/${st.id}/cancel`, { method: 'POST', token: admin });
}
console.log('\nD18: xong.');
