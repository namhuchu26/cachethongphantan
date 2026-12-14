// Hàm dùng chung cho test giai đoạn 2 và các kịch bản demo trong scenarios/.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';

export const BASE = process.env.BASE_URL || 'http://localhost:8080';
export const ADMIN = { email: process.env.ADMIN_EMAIL || 'admin@cinema.local', password: process.env.ADMIN_PASSWORD || 'admin123' };
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function api(path, { method = 'GET', body, token, headers = {} } = {}) {
  const res = await fetch(`${BASE}/api${path}`, {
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

/** Chạy SQL chỉ đọc trên PostgreSQL (để kiểm tra kết quả kịch bản) */
export function sql(query) {
  return docker('exec', 'cds-postgres', 'psql', '-U', process.env.POSTGRES_USER || 'cinema', '-d', process.env.POSTGRES_DB || 'cinema', '-tAc', query);
}

/** Số lần Docker đã khởi động lại container (để chứng minh "không bị khởi động lại") */
export const restartCount = (name) => Number(docker('inspect', '-f', '{{.RestartCount}}', name));
