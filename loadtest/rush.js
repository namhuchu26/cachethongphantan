// KIỂM THỬ TẢI: nhiều người cùng tranh ghế của một suất chiếu (kịch bản D2).
// Không cần cài gì thêm, chỉ cần Node 18+:
//
//   node loadtest/rush.js                       # 5.000 request, 200 đồng thời, suất "Kiểm thử tải"
//   node loadtest/rush.js --requests 2000 --concurrency 100 --showtime 1 --no-reset
//
// Không truyền --showtime: script tự tìm (hoặc tạo) suất của phim ẩn "Kiểm thử tải" ở Phòng 1
// (100 ghế), 30 ngày tới – nên chạy được bất kể database tạo từ bao giờ (suất mẫu có thể đã qua).
//
// Mỗi request: một người ngẫu nhiên giữ một ghế ngẫu nhiên trong 100 ghế.
// Kết quả đúng khi BẬT khóa: đúng 100 lượt giữ thành công (mỗi ghế 1 lần), 0 ghế trùng.
// Khi TẮT khóa (dashboard): số lượt "thành công" > 100 → nhiều người cùng giữ một ghế.

const args = process.argv.slice(2);
const opt = (name, def) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : def;
};
const BASE = opt('base', 'http://localhost:8080');
let SHOWTIME = Number(opt('showtime', 0));
const REQUESTS = Number(opt('requests', 5000));
const CONCURRENCY = Number(opt('concurrency', 200));
const USERS = Number(opt('users', 300));
const RESET = !args.includes('--no-reset');
const ADMIN_EMAIL = opt('admin', process.env.ADMIN_EMAIL || 'admin@cinema.local');
const ADMIN_PASSWORD = opt('admin-password', process.env.ADMIN_PASSWORD || 'admin123');
const LOAD_PASSWORD = 'loadtest123';

async function call(path, { method = 'GET', body, token } = {}) {
  const res = await fetch(`${BASE}/api${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => null);
  return { status: res.status, data, server: res.headers.get('x-served-by') };
}

const percentile = (arr, p) => {
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))] ?? 0;
};

/** Đăng nhập khách thứ i; lần chạy đầu thì đăng ký tài khoản */
async function customerToken(i) {
  const email = `khach${i}@loadtest.local`;
  let r = await call('/auth/login', { method: 'POST', body: { email, password: LOAD_PASSWORD } });
  if (r.status === 401) {
    r = await call('/auth/register', { method: 'POST', body: { email, password: LOAD_PASSWORD, fullName: `Khách tải ${i}` } });
  }
  if (!r.data?.accessToken) throw new Error(`Không đăng nhập được ${email}: ${r.data?.error || r.status}`);
  return r.data.accessToken;
}

/** Suất chiếu dành riêng cho kiểm thử tải: phim ẩn "Kiểm thử tải", Phòng 1 (100 ghế) */
async function loadtestShowtime(admin) {
  const TITLE = 'Kiểm thử tải';
  const movies = (await call('/admin/movies', { token: admin })).data;
  let movie = movies.find((m) => m.title === TITLE);
  if (!movie) {
    const r = await call('/admin/movies', { method: 'POST', token: admin, body: { title: TITLE, genre: 'Kiểm thử', durationMin: 60 } });
    movie = r.data;
    await call(`/admin/movies/${movie.id}`, { method: 'PUT', token: admin, body: { title: TITLE, genre: 'Kiểm thử', durationMin: 60, hidden: true } });
  }
  const from = new Date(Date.now() + 86400000).toISOString();
  const to = new Date(Date.now() + 60 * 86400000).toISOString();
  const list = (await call(`/admin/showtimes?movieId=${movie.id}&from=${from}&to=${to}`, { token: admin })).data;
  if (list.length) return list[0].id;
  // Tạo mới: thử các khung giờ cho tới khi không trùng lịch Phòng 1
  const base = Math.ceil(Date.now() / 3600000) * 3600000 + 30 * 86400000;
  for (let i = 0; i < 50; i++) {
    const startAt = new Date(base + i * 3 * 3600000).toISOString();
    const r = await call('/admin/showtimes', { method: 'POST', token: admin, body: { movieId: movie.id, roomId: 1, startAt, price: 50000 } });
    if (r.status === 201) return r.data.id;
  }
  throw new Error('Không tạo được suất kiểm thử tải');
}

async function main() {
  const login = await call('/auth/login', { method: 'POST', body: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD } });
  if (!login.data?.accessToken) throw new Error(`Không đăng nhập được admin (${ADMIN_EMAIL}): ${login.data?.error || login.status}`);
  const admin = login.data.accessToken;
  const stats = (await call('/admin/stats', { token: admin })).data;
  console.log(`\nKhóa phân tán: ${stats.settings.lockEnabled ? 'BẬT' : 'TẮT'}  |  server sống: ${stats.servers.filter((s) => s.alive).map((s) => s.name).join(', ')}`);

  if (!SHOWTIME) SHOWTIME = await loadtestShowtime(admin);
  console.log(`Suất chiếu: ${SHOWTIME}`);
  if (RESET) {
    await call('/admin/reset', { method: 'POST', body: { showtimeId: SHOWTIME }, token: admin });
    console.log(`Đã reset suất chiếu ${SHOWTIME}`);
  }
  const seatIds = (await call(`/showtimes/${SHOWTIME}/seats`)).data.seats
    .filter((s) => s.status === 'free').map((s) => s.id);
  console.log(`Ghế trống: ${seatIds.length}. Đăng nhập ${USERS} khách (lần đầu sẽ tự đăng ký, mất vài chục giây)…`);

  const tokens = new Array(USERS);
  let nextUser = 0;
  await Promise.all(Array.from({ length: 20 }, async () => {
    while (nextUser < USERS) { const i = nextUser++; tokens[i] = await customerToken(i); }
  }));

  console.log(`Bắn ${REQUESTS} request giữ ghế, ${CONCURRENCY} request đồng thời…\n`);
  const winnersBySeat = new Map();   // seatId → tập người đã giữ được ghế đó
  let wins = 0;
  const byStatus = {};
  const byServer = {};
  const latencies = [];
  let next = 0;
  const started = Date.now();

  async function worker() {
    while (next < REQUESTS) {
      next++;
      const seatId = seatIds[Math.floor(Math.random() * seatIds.length)];
      const userIdx = Math.floor(Math.random() * tokens.length);
      const token = tokens[userIdx];
      const t0 = performance.now();
      let r;
      try {
        r = await call(`/showtimes/${SHOWTIME}/holds`, { method: 'POST', body: { seatIds: [seatId] }, token });
      } catch {
        r = { status: 'network-error', server: null, data: null };
      }
      latencies.push(performance.now() - t0);
      byStatus[r.status] = (byStatus[r.status] || 0) + 1;
      if (r.server) byServer[r.server] = (byServer[r.server] || 0) + 1;
      // Chỉ tính khi ghế THỰC SỰ được thêm vào lượt giữ. Một người bấm lại ghế mình đang giữ cũng
      // nhận 201 (gộp vào lượt giữ đang mở, không thêm gì) – đó không phải "người thứ hai giữ ghế".
      if (r.status === 201 && r.data?.addedSeatIds?.includes(seatId)) {
        if (!winnersBySeat.has(seatId)) winnersBySeat.set(seatId, new Set());
        winnersBySeat.get(seatId).add(userIdx);
        wins++;
      }
    }
  }
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  const secs = (Date.now() - started) / 1000;

  const doubled = [...winnersBySeat.values()].filter((u) => u.size > 1).length;

  console.log('──────────── KẾT QUẢ ────────────');
  console.log(`Thời gian chạy        : ${secs.toFixed(1)} s  (${Math.round(REQUESTS / secs)} request/giây)`);
  console.log(`Độ trễ p50 / p95 / p99 : ${percentile(latencies, 50).toFixed(0)} / ${percentile(latencies, 95).toFixed(0)} / ${percentile(latencies, 99).toFixed(0)} ms`);
  console.log(`Mã trả về             : ${Object.entries(byStatus).map(([k, v]) => `${k}=${v}`).join('  ')}`);
  console.log(`Chia tải theo server  : ${Object.entries(byServer).sort().map(([k, v]) => `${k}=${v}`).join('  ')}`);
  console.log(`Lượt giữ thành công   : ${wins}  trên ${seatIds.length} ghế`);
  if (byStatus[429]) console.log(`Bị giới hạn tốc độ    : ${byStatus[429]} request (429 – hạn mức mỗi người/giây, đếm chung trên Redis)`);
  console.log(`Ghế bị giữ TRÙNG      : ${doubled}`);
  console.log(doubled === 0
    ? '\n✅ Không có ghế nào bị hai người cùng giữ.'
    : `\n❌ ${doubled} ghế bị nhiều người cùng giữ → lỗi đặt trùng (race condition)!`);
}

main().catch((err) => { console.error('Lỗi:', err.message); process.exit(1); });
