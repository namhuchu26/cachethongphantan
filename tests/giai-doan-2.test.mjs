// TEST TÍCH HỢP GIAI ĐOẠN 2 – chịu lỗi trong code (Outbox, rate limit, một lượt giữ mỗi suất,
// đồng hồ chung, phân quyền API vận hành). Chạy trên cả hệ thống thật qua Nginx.
// Các kịch bản phải tắt/bật container (fencing, bầu leader, worker chết) nằm trong scenarios/.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { api, ok, login, register, makeShowtime, hold, pay, waitBooking, waitFor, ADMIN } from './lib.mjs';

let admin, an, binh, st;

before(async () => {
  admin = await login(ADMIN);
  ok(await api('/admin/gateway', { method: 'PUT', token: admin, body: { mode: 'success', delayMs: 100 } }));
  an = await register('g2-an');
  binh = await register('g2-binh');
  st = await makeShowtime(admin, 'Giai đoạn 2');
});

after(async () => {
  await api('/admin/gateway', { method: 'PUT', token: admin, body: { mode: 'auto', delayMs: 800, hangMs: 30000 } });
  if (st) await api(`/admin/showtimes/${st.id}/cancel`, { method: 'POST', token: admin });
});

test('Hạng mục 1 – Outbox: bản Booking sập ngay sau khi ghi đơn → bản khác gửi job thay → PAID', async (t) => {
  const stats = ok(await api('/admin/stats', { token: admin }));
  if (!stats.chaosAllowed) { t.skip('cần ALLOW_CHAOS=1 trong .env'); return; }
  const relayedBefore = stats.outbox.relayed;
  const h = ok(await hold(an.token, st.id, [st.seatId('A1')]), 201);
  ok(await api('/admin/chaos/crash-after-insert', { method: 'POST', token: admin }));

  const key = randomUUID();
  const first = await pay(an.token, h.holdToken, key);
  // Bản nhận đơn đã ghi đơn + outbox rồi chết trước khi gửi RabbitMQ → Nginx trả 502
  assert.equal(first.status, 502, `mong đợi 502 khi bản Booking sập, nhận ${first.status}`);
  // Khách bấm lại (cùng Idempotency-Key) → nhận lại đúng đơn đã ghi
  const again = ok(await pay(an.token, h.holdToken, key), 202);
  assert.equal(again.duplicate, true);
  assert.equal(again.status, 'PENDING');
  // Relay của bản còn sống gửi job bị bỏ quên → Worker xử lý
  const paid = await waitBooking(an.token, again.id, { timeoutMs: 30000 });
  assert.equal(paid.status, 'PAID');
  const after = ok(await api('/admin/stats', { token: admin }));
  assert.ok(after.outbox.relayed > relayedBefore, 'job phải do relay gửi');
  assert.equal(after.outbox.unpublished, 0);
});

test('Hạng mục 2 – rate limit đếm CHUNG trên Redis: 30 request/giây chia cho 3 bản vẫn bị chặn', async () => {
  const rs = await Promise.all(Array.from({ length: 30 }, () =>
    api(`/showtimes/${st.id}/holds`, { method: 'POST', token: binh.token, body: { seatIds: [] } })));
  const limited = rs.filter((r) => r.status === 429);
  assert.ok(limited.length >= 10, `mong đợi ≥ 10 request bị 429, nhận ${limited.length}`);
  // Request bị chặn đến từ nhiều bản Booking khác nhau → bộ đếm là chung, không phải của riêng bản nào
  const servers = new Set(limited.map((r) => r.server));
  assert.ok(servers.size >= 2, `429 phải đến từ ≥ 2 bản Booking, nhận ${[...servers]}`);
  await new Promise((r) => setTimeout(r, 1100));             // hết cửa sổ 1 giây
});

test('Hạng mục 2 – mỗi người một lượt giữ mỗi suất: giữ ghế không kèm holdToken thì gộp vào lượt đang mở', async () => {
  const r1 = ok(await hold(binh.token, st.id, [st.seatId('B1')]), 201);
  const r2 = ok(await hold(binh.token, st.id, [st.seatId('B2')]), 201);   // "tab khác", không gửi holdToken
  assert.equal(r2.holdToken, r1.holdToken);
  assert.deepEqual(r2.seatIds, [st.seatId('B1'), st.seatId('B2')]);
  // Tối đa 8 ghế cho cả suất, dù mở bao nhiêu tab
  const rest = ['B3', 'B4', 'B5', 'B6', 'B7', 'B8', 'A8'].map((l) => st.seatId(l));
  const r3 = await hold(binh.token, st.id, rest);
  assert.equal(r3.status, 400);
  ok(await api(`/holds/${r1.holdToken}`, { method: 'DELETE', token: binh.token }));
});

test('Hạng mục 4 – đồng hồ chung: server trả số mili giây còn lại (ttlMs) tính theo giờ Redis', async () => {
  const { holdTtl } = ok(await api('/admin/stats', { token: admin })).settings;
  const r = ok(await hold(an.token, st.id, [st.seatId('A5')]), 201);
  assert.ok(r.ttlMs > (holdTtl - 3) * 1000 && r.ttlMs <= holdTtl * 1000, `ttlMs=${r.ttlMs}`);
  assert.ok(Array.isArray(r.addedSeatIds) && r.fences[st.seatId('A5')] > 0, 'kèm fencing token của ghế');
  ok(await api(`/holds/${r.holdToken}`, { method: 'DELETE', token: an.token }));
});

test('Hạng mục 3 – đơn lưu fencing token; luồng thường vẫn PAID khi bật fencing', async () => {
  const s = ok(await api('/admin/stats', { token: admin }));
  assert.equal(s.settings.fencingEnabled, true);
  const h = ok(await hold(an.token, st.id, [st.seatId('A3'), st.seatId('A4')]), 201);
  const b = ok(await pay(an.token, h.holdToken), 202);
  assert.equal((await waitBooking(an.token, b.id)).status, 'PAID');
  // Ghế đã bán: không ai giữ được nữa
  assert.equal((await hold(binh.token, st.id, [st.seatId('A3')])).status, 409);
});

test('API vận hành mới chỉ dành cho admin', async () => {
  for (const [method, path, body] of [
    ['PUT', '/admin/fencing', { enabled: false }],
    ['PUT', '/admin/pay-extend', { seconds: 10 }],
    ['POST', '/admin/chaos/crash-after-insert', undefined],
  ]) {
    assert.equal((await api(path, { method, body })).status, 401, path);
    assert.equal((await api(path, { method, body, token: an.token })).status, 403, path);
  }
  const s = ok(await api('/admin/pay-extend', { method: 'PUT', token: admin, body: { seconds: 120 } }));
  assert.equal(s.payExtend, 120);
  assert.equal((await api('/admin/pay-extend', { method: 'PUT', token: admin, body: { seconds: 1 } })).status, 400);
});

test('Hạng mục 4 – ≥ 2 worker và ≥ 2 listener gửi nhịp tim, đúng 1 listener là leader', async () => {
  const { value: s } = await waitFor(async () => {
    const r = ok(await api('/admin/stats', { token: admin }));
    return r.nodes.filter((n) => n.kind === 'worker').length >= 2 ? r : null;
  }, { timeoutMs: 10000, what: 'nhịp tim worker' });
  assert.ok(s.nodes.filter((n) => n.kind === 'listener').length >= 2);   // bản một máy: 2, bản cụm: 3
  assert.equal(s.nodes.filter((n) => n.leader).length, 1);
  assert.ok(s.queue.consumers >= 2, 'RabbitMQ thấy ≥ 2 consumer trên hàng đợi payments');
});
