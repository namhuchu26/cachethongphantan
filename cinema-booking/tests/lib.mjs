// Hàm dùng chung cho test giai đoạn 2 và các kịch bản demo trong scenarios/.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';

export const BASE = process.env.BASE_URL || 'http://localhost:8080';
let base = BASE;
/** Đổi máy nhận request (bản cụm: http://localhost:8081 / 8082 / 8083 – Nginx của máy 1 / 2 / 3) */
export const setBase = (url) => { base = url; };
export const machineBase = (n) => `http://localhost:${8080 + Number(n)}`;
export const ADMIN = { email: process.env.ADMIN_EMAIL || 'admin@cinema.local', password: process.env.ADMIN_PASSWORD || 'admin123' };
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function api(path, { method = 'GET', body, token, headers = {} } = {}) {
  const res = await fetch(`${base}/api${path}`, {
    method,
    headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = res.status === 204 ? null : await res.json().catch(() => null);
  return { status: res.status, data, server: res.headers.get('x-served-by') };
}
export const ok = (r, status = 200) => { assert.equal(r.status, status, JSON.stringify(r.data)); return r.data; };
export const login = async (u) => ok(await api('/auth/login', { method: 'POST', body: u })).accessToken;

const RUN = Date.now().toString(36);
export async function register(name) {
  const r = ok(await api('/auth/register', { method: 'POST', body: { email: `${name}-${RUN}@test.local`, password: 'secret123', fullName: `Test ${name}` } }), 201);
  return { token: r.accessToken, user: r.user };
}

/** Tạo phim + phòng (mặc định 2 hàng × 8 ghế thường) + một suất chiếu sau `minutes` phút. */
export async function makeShowtime(admin, label, minutes = 300, layout = ['SSSSSSSS', 'SSSSSSSS']) {
  const movieId = ok(await api('/admin/movies', { method: 'POST', token: admin, body: { title: `${label} ${RUN}`, genre: 'Test', durationMin: 60 } }), 201).id;
  const roomId = ok(await api('/admin/rooms', { method: 'POST', token: admin, body: { name: `${label} ${RUN}`, layout } }), 201).id;
  const startAt = new Date(Date.now() + minutes * 60000).toISOString();
  const id = ok(await api('/admin/showtimes', { method: 'POST', token: admin, body: { movieId, roomId, startAt, price: 60000 } }), 201).id;
  const seats = ok(await api(`/showtimes/${id}/seats`)).seats;
  return { id, seats, seatId: (label) => seats.find((s) => s.label === label).id };
}

export const hold = (token, showtimeId, seatIds, holdToken) =>
  api(`/showtimes/${showtimeId}/holds`, { method: 'POST', token, body: { seatIds, holdToken } });

export const pay = (token, holdToken, key = randomUUID()) =>
  api('/bookings', { method: 'POST', token, body: { holdToken }, headers: { 'Idempotency-Key': key } });

export async function waitBooking(token, id, { until = (b) => b.status !== 'PENDING', timeoutMs = 30000 } = {}) {
  const t0 = Date.now();
  for (;;) {
    const r = await api(`/bookings/${id}`, { token });
    if (r.status === 200 && until(r.data)) return r.data;
    if (Date.now() - t0 > timeoutMs) throw new Error(`Đơn ${id} vẫn ${r.data?.status} sau ${timeoutMs} ms`);
    await sleep(300);
  }
}

/** Chạy lệnh docker (cho kịch bản demo cần tắt/bật container) */
export function docker(...args) {
  return execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

export async function waitFor(check, { timeoutMs = 30000, everyMs = 500, what = 'điều kiện' } = {}) {
  const t0 = Date.now();
  for (;;) {
    const v = await check();
    if (v) return { value: v, ms: Date.now() - t0 };
    if (Date.now() - t0 > timeoutMs) throw new Error(`Quá ${timeoutMs} ms chờ ${what}`);
    await sleep(everyMs);
  }
}

/** Chạy SQL chỉ đọc trên PostgreSQL – bản một máy: cds-postgres; bản cụm: bản chính hiện tại (hỏi Patroni) */
export function sql(query) {
  let container = 'cds-postgres';
  try {
    const cluster = JSON.parse(execFileSync('docker', ['exec', 'cds-may1-pg', 'curl', '-s', 'http://127.0.0.1:8008/cluster'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }));
    const leader = cluster.members.find((m) => m.role === 'leader');
    if (leader) container = `cds-${leader.name}-pg`;
  } catch { /* bản một máy, hoặc may1 không chạy – thử các máy khác */
    for (const n of [2, 3]) {
      try {
        const c = JSON.parse(execFileSync('docker', ['exec', `cds-may${n}-pg`, 'curl', '-s', 'http://127.0.0.1:8008/cluster'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }));
        const l = c.members.find((m) => m.role === 'leader');
        if (l) { container = `cds-${l.name}-pg`; break; }
      } catch { /* thử máy kế */ }
    }
  }
  return docker('exec', container, 'psql', '-U', process.env.POSTGRES_USER || 'cinema', '-d', process.env.POSTGRES_DB || 'cinema', '-tAc', query);
}

/** Số lần Docker đã khởi động lại container (để chứng minh "không bị khởi động lại") */
export const restartCount = (name) => Number(docker('inspect', '-f', '{{.RestartCount}}', name));

/**
 * Tên container theo bản đang chạy (để một kịch bản chạy được trên cả hai bản):
 *   bản một máy:  booking-1, payment-worker-1, expiry-listener-1, cds-redis-1, cds-rabbitmq-1
 *   bản cụm:      cds-may1-booking, cds-may1-worker, cds-may1-listener, cds-may1-redis, cds-may1-rabbitmq
 * Tên thành phần (trên trang Vận hành) → container: "booking-may1" → "cds-may1-booking", "redis-1" → "cds-redis-1"…
 */
export async function topology(admin) {
  const s = ok(await api('/admin/stats', { token: admin }));
  const cluster = Boolean(s.infra?.postgres);
  const container = (name) => {
    const m = /^(booking|worker|listener)-(may\d+)$/.exec(name);
    if (m) return `cds-${m[2]}-${m[1]}`;
    return name;                                  // bản một máy: tên thành phần = tên container
  };
  const infra = (name, role) => (cluster ? `cds-${name}-${role}` : `cds-${name}`);   // name: "may1" | "redis-1"
  return {
    cluster,
    bookings: s.servers.map((x) => container(x.name)),
    workers: s.nodes.filter((n) => n.kind === 'worker').map((n) => container(n.name)),
    listeners: s.nodes.filter((n) => n.kind === 'listener').map((n) => container(n.name)),
    container,
    redisContainer: (name) => infra(name, 'redis'),
    rabbitContainer: (name) => infra(name, 'rabbitmq'),
  };
}

/**
 * Lưu lượng nền: mỗi khách liên tục giữ một ghế ngẫu nhiên, 1/4 số lần thì thanh toán, còn lại nhả ghế.
 * Trả về { stop() } – stop() dừng và trả về { ops: [{t, status, ms}], bookings: [{token, id}] }.
 */
export function startTraffic({ st, users, payRatio = 0.25, pauseMs = 150 }) {
  const ids = st.seats.map((s) => s.id);
  const ops = [];
  const bookings = [];
  let running = true;
  async function customer(u) {
    while (running) {
      const seat = ids[Math.floor(Math.random() * ids.length)];
      const t0 = Date.now();
      let r;
      try { r = await hold(u.token, st.id, [seat]); } catch { r = { status: 'network' }; }
      ops.push({ t: t0, status: r.status, ms: Date.now() - t0 });
      if (r.status === 201 && r.data.addedSeatIds.length) {
        if (Math.random() < payRatio) {
          const t1 = Date.now();
          let p;
          try { p = await pay(u.token, r.data.holdToken); } catch { p = { status: 'network' }; }
          ops.push({ t: t1, status: p.status, ms: Date.now() - t1 });
          if (p.status === 202) bookings.push({ token: u.token, id: p.data.id });
        } else {
          await api(`/holds/${r.data.holdToken}`, { method: 'DELETE', token: u.token }).catch(() => {});
        }
      }
      await sleep(pauseMs);
    }
  }
  const all = users.map(customer);
  return { ops, bookings, async stop() { running = false; await Promise.all(all); return { ops, bookings }; } };
}

/** Tóm tắt lỗi so với mốc t0: số lỗi, khoảng thời gian có lỗi, độ trễ lớn nhất */
export function summarize(ops, t0) {
  const bad = ops.filter((o) => o.status === 'network' || o.status >= 500);
  const after = ops.filter((o) => o.t >= t0 - 500);
  return {
    total: ops.length,
    errors: bad.length,
    window: bad.length ? [((bad[0].t - t0) / 1000).toFixed(1), ((bad.at(-1).t + bad.at(-1).ms - t0) / 1000).toFixed(1)] : null,
    maxMs: after.length ? Math.max(...after.map((o) => o.ms)) : 0,
    byStatus: ops.reduce((m, o) => ({ ...m, [o.status]: (m[o.status] || 0) + 1 }), {}),
  };
}

/** Cắt / nối mạng một máy của cụm giả lập (giống tailscale down / up) */
export const isolate = (n) => docker('network', 'disconnect', 'cds-cluster', `cds-may${n}`);
export const reconnect = (n) => docker('network', 'connect', '--ip', `172.29.0.1${n}`, 'cds-cluster', `cds-may${n}`);
