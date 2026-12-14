// KIỂM THỬ TÍCH HỢP – chạy trên cả hệ thống thật (Nginx → 3 Booking Server → Redis/PostgreSQL/RabbitMQ → Worker → cổng thanh toán).
// Cần hệ thống đang chạy:  docker compose up -d --build
// Chạy:                    node --test tests/        (hoặc npm run test:integration)
//
// Bộ test tự tạo phòng, phim, suất chiếu và khách hàng riêng, không đụng dữ liệu mẫu.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

const BASE = process.env.BASE_URL || 'http://localhost:8080';
const ADMIN = { email: process.env.ADMIN_EMAIL || 'admin@cinema.local', password: process.env.ADMIN_PASSWORD || 'admin123' };
const STAFF = { email: 'staff@cinema.local', password: 'staff123' };
const RUN = Date.now().toString(36);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(path, { method = 'GET', body, token, headers = {} } = {}) {
  const res = await fetch(`${BASE}/api${path}`, {
    method,
    headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = res.status === 204 ? null : await res.json().catch(() => null);
  return { status: res.status, data, server: res.headers.get('x-served-by') };
}
const ok = (r, status = 200) => { assert.equal(r.status, status, JSON.stringify(r.data)); return r.data; };
const login = async (u) => ok(await api('/auth/login', { method: 'POST', body: u })).accessToken;

async function register(name) {
  const r = ok(await api('/auth/register', { method: 'POST', body: { email: `${name}-${RUN}@test.local`, password: 'secret123', fullName: `Test ${name}` } }), 201);
  return { token: r.accessToken, user: r.user };
}

let admin, staff, an, binh;
let movieId, roomId, seats, stSoon, stLater;

async function seatMap(showtimeId, token) { return ok(await api(`/showtimes/${showtimeId}/seats`, { token })); }
async function hold(token, showtimeId, seatIds, holdToken) {
  return api(`/showtimes/${showtimeId}/holds`, { method: 'POST', token, body: { seatIds, holdToken } });
}
async function waitBooking(token, id, { until = (b) => b.status !== 'PENDING', timeoutMs = 30000 } = {}) {
  const t0 = Date.now();
  for (;;) {
    const b = ok(await api(`/bookings/${id}`, { token }));
    if (until(b)) return b;
    if (Date.now() - t0 > timeoutMs) throw new Error(`Đơn ${id} vẫn ${b.status} sau ${timeoutMs} ms`);
    await sleep(300);
  }
}
/** Giữ ghế + thanh toán + chờ kết quả */
async function buy(token, showtimeId, seatIds) {
  const h = ok(await hold(token, showtimeId, seatIds), 201);
  const b = ok(await api('/bookings', { method: 'POST', token, body: { holdToken: h.holdToken }, headers: { 'Idempotency-Key': randomUUID() } }), 202);
  return waitBooking(token, b.id);
}
const setGateway = (body) => api('/admin/gateway', { method: 'PUT', token: admin, body });

before(async () => {
  admin = await login(ADMIN);
  staff = await login(STAFF);
  ok(await setGateway({ mode: 'success', delayMs: 100 }));
  an = await register('an');
  binh = await register('binh');
  movieId = ok(await api('/admin/movies', { method: 'POST', token: admin, body: { title: `Phim test ${RUN}`, genre: 'Test', durationMin: 60 } }), 201).id;
  // 3 hàng × 9 cột, cột 5 là lối đi, ghế C1 hỏng
  roomId = ok(await api('/admin/rooms', { method: 'POST', token: admin, body: { name: `Phòng test ${RUN}`, layout: ['VVVV.VVVV', 'SSSS.SSSS', 'XSSS.SSSS'] } }), 201).id;
  const at = (min) => new Date(Date.now() + min * 60000).toISOString();
  stSoon = ok(await api('/admin/showtimes', { method: 'POST', token: admin, body: { movieId, roomId, startAt: at(30), price: 50000, vipSurcharge: 10000 } }), 201).id;
  stLater = ok(await api('/admin/showtimes', { method: 'POST', token: admin, body: { movieId, roomId, startAt: at(300), price: 70000 } }), 201).id;
  seats = (await seatMap(stLater)).seats;
});

after(async () => {
  await setGateway({ mode: 'auto', delayMs: 800, hangMs: 30000 });
  for (const id of [stSoon, stLater]) if (id) await api(`/admin/showtimes/${id}/cancel`, { method: 'POST', token: admin });
});

const seatId = (label) => seats.find((s) => s.label === label).id;

test('F1: đăng ký trùng email, sai mật khẩu, phân quyền', async () => {
  const dup = await api('/auth/register', { method: 'POST', body: { email: an.user.email, password: 'secret123', fullName: 'Trùng' } });
  assert.equal(dup.status, 409);
  assert.equal((await api('/auth/login', { method: 'POST', body: { email: an.user.email, password: 'sai-mat-khau' } })).status, 401);
  assert.equal((await api('/admin/stats')).status, 401);
  assert.equal((await api('/admin/stats', { token: an.token })).status, 403);
  assert.equal((await api('/checkin', { method: 'POST', token: an.token, body: { code: 'x' } })).status, 403);
  assert.equal((await api('/admin/stats', { token: admin })).status, 200);
});

test('F1: khóa tài khoản → token bị thu hồi ngay trên mọi bản Booking', async () => {
  const c = await register('cuong');
  ok(await api('/me', { token: c.token }));
  ok(await api(`/admin/users/${c.user.id}`, { method: 'PUT', token: admin, body: { disabled: true } }));
  // Gọi 6 lần để rơi vào cả 3 bản Booking (Nginx chia vòng)
  for (let i = 0; i < 6; i++) assert.equal((await api('/me', { token: c.token })).status, 401);
  assert.equal((await api('/auth/login', { method: 'POST', body: { email: c.user.email, password: 'secret123' } })).status, 403);
});

test('Sơ đồ ghế: lối đi, ghế hỏng, không lộ tên người giữ (S6)', async () => {
  const map = await seatMap(stLater);
  assert.equal(map.seats.length, 24); // 3 × 8 ghế (cột 5 là lối đi)
  assert.equal(map.seats.find((s) => s.label === 'C1').status, 'broken');
  assert.equal((await hold(an.token, stLater, [seatId('C1')])).status, 409);
  const h = ok(await hold(an.token, stLater, [seatId('B2')]), 201);
  const forBinh = await seatMap(stLater, binh.token);
  const b2 = forBinh.seats.find((s) => s.label === 'B2');
  assert.equal(b2.status, 'held');
  assert.equal(b2.holder, undefined);
  assert.equal((await seatMap(stLater, an.token)).seats.find((s) => s.label === 'B2').status, 'mine');
  assert.equal((await hold(binh.token, stLater, [seatId('B2')])).status, 409); // khóa phân tán
  ok(await api(`/holds/${h.holdToken}`, { method: 'DELETE', token: an.token }));   // trả ghế cho test sau
});

test('S1: thêm ghế song song vào một lượt giữ – đơn có đủ mọi ghế', async () => {
  const first = ok(await hold(an.token, stLater, [seatId('A1')]), 201);
  const labels = ['A2', 'A3', 'A4', 'A6', 'A7', 'A8'];
  const rs = await Promise.all(labels.map((l) => hold(an.token, stLater, [seatId(l)], first.holdToken)));
  rs.forEach((r) => assert.equal(r.status, 201, JSON.stringify(r.data)));
  const b = ok(await api('/bookings', { method: 'POST', token: an.token, body: { holdToken: first.holdToken }, headers: { 'Idempotency-Key': randomUUID() } }), 202);
  assert.equal(b.seatIds.length, 7);
  const paid = await waitBooking(an.token, b.id);
  assert.equal(paid.status, 'PAID');
  assert.equal(paid.total, 7 * 90000); // hàng A là VIP: 70.000 + 20.000
});

test('D6: gửi trùng thanh toán cùng Idempotency-Key → một đơn', async () => {
  const h = ok(await hold(binh.token, stLater, [seatId('B6')]), 201);
  const key = randomUUID();
  const send = () => api('/bookings', { method: 'POST', token: binh.token, body: { holdToken: h.holdToken }, headers: { 'Idempotency-Key': key } });
  const [r1, r2] = await Promise.all([send(), send()]);
  assert.equal(r1.status, 202); assert.equal(r2.status, 202);
  assert.equal(r1.data.id, r2.data.id);
  assert.equal((await waitBooking(binh.token, r1.data.id)).status, 'PAID');
});

test('F2: Vé của tôi + chi tiết có QR, khách khác không xem được', async () => {
  const list = ok(await api('/me/bookings?scope=upcoming', { token: an.token }));
  const paid = list.items.find((b) => b.status === 'PAID');
  assert.ok(paid);
  const d = ok(await api(`/me/bookings/${paid.id}`, { token: an.token }));
  assert.ok(d.tickets.length > 0);
  assert.match(d.tickets[0].qr, /<svg/);
  assert.match(d.tickets[0].qrText, /^CDS1\.\d+\./);
  assert.equal((await api(`/me/bookings/${paid.id}`, { token: binh.token })).status, 404);
});

test('F3: 10 cửa soát cùng quét một QR → đúng 1 lần cho vào; QR giả bị chặn', async () => {
  const b = await buy(binh.token, stSoon, [(await seatMap(stSoon)).seats.find((s) => s.label === 'B3').id]);
  assert.equal(b.status, 'PAID');
  const d = ok(await api(`/me/bookings/${b.id}`, { token: binh.token }));
  const code = d.tickets[0].qrText;
  const rs = await Promise.all(Array.from({ length: 10 }, () => api('/checkin', { method: 'POST', token: staff, body: { code } })));
  assert.equal(rs.filter((r) => r.status === 200 && r.data.result === 'OK').length, 1);
  assert.equal(rs.filter((r) => r.status === 409 && r.data.result === 'USED').length, 9);
  const fake = `${code.slice(0, -1)}${code.endsWith('A') ? 'B' : 'A'}`;
  assert.equal((await api('/checkin', { method: 'POST', token: staff, body: { code: fake } })).data.result, 'INVALID');
  // Suất sắp chiếu (< 2 giờ) thì không hủy được
  assert.equal((await api(`/me/bookings/${b.id}/cancel`, { method: 'POST', token: binh.token })).status, 409);
});

test('F5: hủy vé → hoàn tiền → ghế mở bán lại cho người khác', async () => {
  const b = await buy(an.token, stLater, [seatId('B7'), seatId('B8')]);
  assert.equal(b.status, 'PAID');
  ok(await api(`/me/bookings/${b.id}/cancel`, { method: 'POST', token: an.token }), 202);
  const done = await waitBooking(an.token, b.id, { until: (x) => ['CANCELLED', 'REFUND_FAILED'].includes(x.status) });
  assert.equal(done.status, 'CANCELLED');
  const map = await seatMap(stLater, binh.token);
  assert.equal(map.seats.find((s) => s.label === 'B7').status, 'free');
  const again = await buy(binh.token, stLater, [seatId('B7')]);
  assert.equal(again.status, 'PAID');
  // Hủy lần hai: API idempotent (trả lại kết quả cũ), cổng thanh toán chỉ có ĐÚNG MỘT lệnh hoàn tiền
  const second = ok(await api(`/me/bookings/${b.id}/cancel`, { method: 'POST', token: an.token }), 202);
  assert.equal(second.already, true);
  const tx = ok(await api('/admin/gateway/transactions', { token: admin }));
  assert.equal(tx.filter((t) => t.idempotencyKey === `refund-${b.id}`).length, 1);
});

test('F7: cổng thanh toán treo → Worker hỏi lại theo idempotency key, không trừ tiền 2 lần', async () => {
  ok(await setGateway({ mode: 'hang', hangMs: 8000 }));
  try {
    const h = ok(await hold(an.token, stLater, [seatId('C2')]), 201);
    const b = ok(await api('/bookings', { method: 'POST', token: an.token, body: { holdToken: h.holdToken }, headers: { 'Idempotency-Key': randomUUID() } }), 202);
    const done = await waitBooking(an.token, b.id, { timeoutMs: 40000 });
    assert.equal(done.status, 'PAID');
    const tx = ok(await api('/admin/gateway/transactions', { token: admin }));
    assert.equal(tx.filter((t) => t.idempotencyKey === `charge-${b.id}`).length, 1);
  } finally {
    ok(await setGateway({ mode: 'success' }));
  }
});

test('F7: thẻ bị từ chối → đơn FAILED, ghế được nhả', async () => {
  ok(await setGateway({ mode: 'decline' }));
  try {
    const b = await buy(binh.token, stLater, [seatId('C3')]);
    assert.equal(b.status, 'FAILED');
    await sleep(300);
    assert.equal((await seatMap(stLater)).seats.find((s) => s.label === 'C3').status, 'free');
  } finally {
    ok(await setGateway({ mode: 'success' }));
  }
});

test('F4: đổi giá → mọi bản Booking dùng giá mới ngay (vô hiệu hóa cache qua Pub/Sub)', async () => {
  const map0 = await seatMap(stLater); // làm nóng cache ở các bản
  await seatMap(stLater); await seatMap(stLater);
  const st = map0.showtime;
  ok(await api(`/admin/showtimes/${stLater}`, { method: 'PUT', token: admin, body: { movieId, roomId, startAt: st.startAt, price: 75000, vipSurcharge: 20000 } }), 204);
  const servers = new Set();
  for (let i = 0; i < 6; i++) {
    const r = await api(`/showtimes/${stLater}/seats`);
    servers.add(r.server);
    assert.equal(r.data.showtime.price, 75000, `bản ${r.server} vẫn trả giá cũ`);
  }
  assert.ok(servers.size >= 2, 'cần ít nhất 2 bản Booking trả lời');
});

test('F4: hai suất trùng giờ cùng phòng → database chặn (EXCLUDE)', async () => {
  const startAt = new Date(Date.now() + 301 * 60000).toISOString();
  const rs = await Promise.all([1, 2].map(() => api('/admin/showtimes', { method: 'POST', token: admin, body: { movieId, roomId, startAt, price: 1000 } })));
  assert.deepEqual(rs.map((r) => r.status).sort(), [409, 409]); // trùng với stLater
});

test('S3: suất còn dưới 15 phút → ngừng bán', async () => {
  const room2 = ok(await api('/admin/rooms', { method: 'POST', token: admin, body: { name: `Phòng test2 ${RUN}`, layout: ['SS'] } }), 201).id;
  const id = ok(await api('/admin/showtimes', { method: 'POST', token: admin, body: { movieId, roomId: room2, startAt: new Date(Date.now() + 10 * 60000).toISOString(), price: 1000 } }), 201).id;
  const map = await seatMap(id);
  assert.equal(map.showtime.bookable, false);
  assert.equal((await hold(an.token, id, [map.seats[0].id])).status, 409);
  await api(`/admin/showtimes/${id}/cancel`, { method: 'POST', token: admin });
});

test('F6: báo cáo doanh thu có số liệu', async () => {
  const r = ok(await api('/admin/reports', { token: admin }));
  assert.ok(r.totals.gross > 0);
  assert.ok(r.totals.refunded > 0);
  assert.equal(r.totals.net, r.totals.gross - r.totals.refunded);
});
