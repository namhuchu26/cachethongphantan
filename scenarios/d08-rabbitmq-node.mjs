// KỊCH BẢN D8 – Nút RabbitMQ chết (giai đoạn 3, hạng mục 6: cụm 3 nút, quorum queue / Raft).
//
//   node scenarios/d08-rabbitmq-node.mjs
//
// 1. Tắt 2 Payment Worker để đơn nằm lại trong hàng đợi. Đặt 3 vé → hàng đợi payments có 3 tin.
// 2. docker stop nút đang là LEADER của queue payments → 2 nút còn lại bầu leader mới (Raft).
//    3 tin vẫn còn (đã được ghi lên đa số trước khi xác nhận). Đặt thêm 2 vé vẫn được.
// 3. (Nâng cao) tắt thêm một nút → chỉ còn 1/3, MẤT ĐA SỐ → queue ngừng nhận tin (chọn nhất quán
//    thay vì sẵn sàng). API thanh toán VẪN nhận đơn nhờ Outbox: job nằm trong PostgreSQL.
// 4. Bật lại 2 nút → relay gửi các job còn trong outbox. Bật Worker → cả 6 đơn PAID, không mất đơn nào.
// Kiểm tra thêm: Booking Server không bị Docker khởi động lại (tự nối sang nút khác).
import assert from 'node:assert/strict';
import { api, ok, login, register, makeShowtime, hold, pay, docker, waitFor, waitBooking, restartCount, topology, ADMIN, sleep } from '../tests/lib.mjs';

const say = (...a) => console.log('  ', ...a);
const admin = await login(ADMIN);
const topo = await topology(admin);
const WORKERS = topo.workers;
const BOOKING = topo.bookings;
const stats = async () => ok(await api('/admin/stats', { token: admin }));
const rabbit = async () => (await stats()).infra?.rabbitmq;

const st = await makeShowtime(admin, 'D8');
const buyers = await Promise.all(Array.from({ length: 6 }, (_, i) => register(`d8-${i}`)));
const labels = ['A1', 'A2', 'A3', 'A4', 'A5', 'A6'];
const orders = [];
async function book(i) {
  const h = ok(await hold(buyers[i].token, st.id, [st.seatId(labels[i])]), 201);
  const t0 = Date.now();
  const b = await pay(buyers[i].token, h.holdToken);
  assert.equal(b.status, 202, JSON.stringify(b.data));
  orders.push({ token: buyers[i].token, id: b.data.id });
  return Date.now() - t0;
}
const restartsBefore = BOOKING.map(restartCount);
ok(await api('/admin/gateway', { method: 'PUT', token: admin, body: { mode: 'success', delayMs: 100 } }));
const stopped = [];
try {
  const { value: r0 } = await waitFor(async () => { const r = await rabbit(); return r?.payments?.leader ? r : null; }, { what: 'đọc cụm RabbitMQ' });
  say(`cụm: ${r0.nodes.map((n) => `${n.name}${n.running ? '' : ' (chết)'}`).join(', ')}; queue payments kiểu ${r0.payments.type}, leader ${r0.payments.leader}, bản sao ${r0.payments.members.join(', ')}`);
  assert.equal(r0.payments.type, 'quorum');
  assert.equal(r0.payments.members.length, 3);

  docker('stop', ...WORKERS);
  say('đã tắt 2 Payment Worker');
  for (let i = 0; i < 3; i++) await book(i);
  await waitFor(async () => (await rabbit())?.payments?.messages === 3, { timeoutMs: 15000, what: '3 tin trong queue' });
  say('đặt 3 vé → queue payments có 3 tin');

  const leader = r0.payments.leader;
  docker('stop', topo.rabbitContainer(leader));
  stopped.push(topo.rabbitContainer(leader));
  say(`docker stop ${topo.rabbitContainer(leader)} (leader của queue)`);
  const { value: r1, ms } = await waitFor(async () => {
    const r = await rabbit();
    // Ngay sau khi đổi leader, Management API chưa có số tin (undefined) → chờ có số liệu
    return r?.payments?.leader && r.payments.leader !== leader && r.payments.online.length === 2
      && typeof r.payments.messages === 'number' ? r : null;
  }, { timeoutMs: 30000, what: 'bầu leader mới' });
  say(`queue payments có leader mới: ${r1.payments.leader} (sau ${(ms / 1000).toFixed(1)} giây), tin còn trong queue: ${r1.payments.messages}`);
  assert.equal(r1.payments.messages, 3, 'không mất tin nào');
  for (let i = 3; i < 5; i++) await book(i);
  await waitFor(async () => (await rabbit())?.payments?.messages === 5, { timeoutMs: 15000, what: '5 tin trong queue' });
  say('đặt thêm 2 vé khi chỉ còn 2/3 nút → vẫn được, queue có 5 tin');

  // Nâng cao: mất đa số
  const second = r1.nodes.find((n) => n.running && n.name !== r1.payments.leader)?.name || r1.payments.leader;
  docker('stop', topo.rabbitContainer(second));
  stopped.push(topo.rabbitContainer(second));
  say(`docker stop ${topo.rabbitContainer(second)} → chỉ còn 1/3 nút, MẤT ĐA SỐ`);
  await sleep(3000);
  const ms6 = await book(5);
  const { value: s6 } = await waitFor(async () => { const s = await stats(); return s.outbox.unpublished >= 1 ? s : null; },
    { timeoutMs: 15000, what: 'job nằm lại trong outbox' });
  say(`đặt vé thứ 6 khi mất đa số → API vẫn trả 202 sau ${ms6} ms; job nằm trong outbox (chưa gửi: ${s6.outbox.unpublished})`);

  docker('start', ...stopped.reverse());
  say(`bật lại ${stopped.join(', ')}`);
  stopped.length = 0;
  const { ms: msBack } = await waitFor(async () => {
    const s = await stats().catch(() => null);
    return s?.infra?.rabbitmq?.nodes.filter((n) => n.running).length === 3 && s.outbox.unpublished === 0;
  }, { timeoutMs: 120000, everyMs: 1000, what: 'cụm hồi phục và relay gửi hết outbox' });
  say(`cụm đủ 3 nút, relay đã gửi hết outbox sau ${(msBack / 1000).toFixed(0)} giây`);
  await waitFor(async () => (await rabbit())?.payments?.messages === 6, { timeoutMs: 20000, what: '6 tin trong queue' });
  say('queue payments có đủ 6 tin');

  docker('start', ...WORKERS);
  const res = await Promise.all(orders.map((o) => waitBooking(o.token, o.id, { timeoutMs: 60000 })));
  say(`bật Worker → ${res.map((r) => r.status).join(', ')}`);
  assert.ok(res.every((r) => r.status === 'PAID'), 'cả 6 đơn phải PAID');
  assert.deepEqual(BOOKING.map(restartCount), restartsBefore, 'Booking Server không bị khởi động lại');
  say('không bản Booking nào bị Docker khởi động lại (tự nối sang nút RabbitMQ khác)');
  console.log('   ✅ Mất leader: Raft bầu leader mới, không mất tin. Mất đa số: queue dừng nhận nhưng Outbox giữ đơn → không mất đơn nào.');
} finally {
  if (stopped.length) docker('start', ...stopped);
  docker('start', ...WORKERS);
  await api('/admin/gateway', { method: 'PUT', token: admin, body: { mode: 'auto', delayMs: 800, hangMs: 30000 } });
  await api(`/admin/showtimes/${st.id}/cancel`, { method: 'POST', token: admin });
}
console.log('\nD8: xong.');
