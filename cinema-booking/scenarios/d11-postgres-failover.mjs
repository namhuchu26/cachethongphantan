// KỊCH BẢN D11 – Máy giữ PostgreSQL BẢN CHÍNH bị cắt mạng (giai đoạn 4, hạng mục 8c: Patroni + etcd).
//
//   BASE_URL=http://localhost:8081 node scenarios/d11-postgres-failover.mjs
//
// 1. Mua 5 đơn và chờ tới khi khách THẤY PAID (đã ghi vào bản chính + bản phụ đồng bộ).
// 2. 6 khách đặt vé liên tục qua Nginx của máy khác, rồi cắt mạng máy giữ bản chính.
// 3. Bản chính cũ không gia hạn được "chìa khóa" trên etcd (nó ở phía thiểu số) → TỰ HẠ xuống chỉ đọc.
//    Sau ~30 giây (ttl) chìa khóa hết hạn, 2 máy còn lại tranh chìa khóa, etcd (2/3) chỉ cho một bên
//    lấy → bên đó promote. Không ai gõ lệnh gì. Đo khoảng thời gian không ghi được.
// 4. Không mất vé: 5 đơn PAID ở bước 1 vẫn có đủ vé trong bản chính mới (nhờ synchronous_mode).
// 5. Nối mạng lại → bản chính cũ tự tua lại (pg_rewind) và làm bản phụ của bản chính mới.
import assert from 'node:assert/strict';
import {
  api, ok, login, register, makeShowtime, hold, pay, docker, waitFor, waitBooking, sql, topology, ADMIN, sleep,
  setBase, machineBase, startTraffic, summarize, isolate, reconnect,
} from '../tests/lib.mjs';

const say = (...a) => console.log('  ', ...a);
const admin0 = await login(ADMIN);
if (!(await topology(admin0)).cluster) { console.log('D11 chỉ chạy trên bản cụm (node cluster/cum.mjs up).'); process.exit(0); }
const s0 = ok(await api('/admin/stats', { token: admin0 }));
const old = s0.infra.postgres.primary;
const X = Number(old.replace('may', ''));
const Y = X === 1 ? 2 : 1;
const timelineOf = (s) => s.infra.postgres.members.find((m) => m.role === 'leader')?.timeline;
const tl0 = timelineOf(s0);
say(`PostgreSQL: bản chính ${old} (timeline ${tl0}); ${s0.infra.postgres.members.filter((m) => m.role !== 'leader').map((m) => `${m.name} ${m.role}`).join(', ')}`);

setBase(machineBase(Y));
const admin = await login(ADMIN);
const stats = async () => ok(await api('/admin/stats', { token: admin }));
ok(await api('/admin/gateway', { method: 'PUT', token: admin, body: { mode: 'success', delayMs: 100 } }));
const st = await makeShowtime(admin, `D11 ${old}`, 300, Array.from({ length: 10 }, () => 'SSSSSSSSSS'));

// 1. Đơn đã PAID trước sự cố
const buyer = await register('d11-truoc');
const confirmed = [];
for (const l of ['J1', 'J2', 'J3', 'J4', 'J5']) {
  const h = ok(await hold(buyer.token, st.id, [st.seatId(l)]), 201);
  const b = ok(await pay(buyer.token, h.holdToken), 202);
  assert.equal((await waitBooking(buyer.token, b.id)).status, 'PAID');
  confirmed.push(b.id);
}
say(`5 đơn đã PAID trước sự cố (khách đã thấy "đặt vé thành công")`);

// 2. Lưu lượng + cắt mạng
const users = await Promise.all(Array.from({ length: 6 }, (_, i) => register(`d11-${i}`)));
const traffic = startTraffic({ st: { ...st, seats: st.seats.filter((s) => s.row !== 'J') }, users });
await sleep(4000);
const t0 = Date.now();
isolate(X);
say(`>>> CẮT MẠNG ${old} (đang giữ bản chính PostgreSQL), đặt vé qua Nginx của may${Y}`);
let newPrimary;
try {
  const { value, ms } = await waitFor(async () => {
    const s = await stats().catch(() => null);
    const p = s?.infra?.postgres?.primary;
    return p && p !== old ? s : null;
  }, { timeoutMs: 120000, everyMs: 500, what: 'Patroni bầu bản chính mới' });
  newPrimary = value.infra.postgres.primary;
  // Ngay sau khi promote, API Patroni còn báo timeline cũ vài giây → chờ timeline tăng
  const { value: tl1 } = await waitFor(async () => { const t = timelineOf(await stats()); return t > tl0 ? t : null; },
    { timeoutMs: 20000, what: 'timeline tăng' });
  say(`Patroni bầu ${newPrimary} làm bản chính mới sau ${(ms / 1000).toFixed(1)} giây (timeline ${tl0} → ${tl1})`);

  // 3. Bản chính cũ (bị cô lập) đã tự hạ xuống
  const oldRole = JSON.parse(docker('exec', `cds-${old}-pg`, 'curl', '-s', 'http://127.0.0.1:8008/patroni')).role;
  let oldWrite;
  try { oldWrite = docker('exec', `cds-${old}-pg`, 'psql', '-U', 'postgres', '-d', 'cinema', '-tAc', 'CREATE TEMP TABLE d11_ghi_thu (x int); INSERT INTO audit_log (action, entity) VALUES (\'d11\', \'test\') RETURNING id'); } catch (e) { oldWrite = (e.stderr || e.message).split('\n').find((l) => l.includes('ERROR')) || e.message; }
  say(`bản chính cũ ${old} (bị cô lập): Patroni báo vai trò "${oldRole}", thử ghi → ${oldWrite.trim()}`);
  assert.notEqual(oldRole, 'primary', 'bản chính cũ phải tự hạ cấp khi mất liên lạc với etcd');
  assert.match(oldWrite, /read-only|recovery/, 'bản chính cũ không được nhận ghi');
} finally {
  reconnect(X);
  say(`>>> NỐI MẠNG LẠI ${old}`);
}
await sleep(5000);
const { ops, bookings } = await traffic.stop();
const writes = ops.filter((o) => o.status === 202 || o.status === 201);
const sum = summarize(ops, t0);
const lastOkBefore = Math.max(...writes.filter((o) => o.t < t0).map((o) => o.t));
const firstOkAfter = Math.min(...writes.filter((o) => o.t > t0 + 2000 && o.t + o.ms > t0).map((o) => o.t + o.ms));
say(`lưu lượng: ${sum.total} request, ${sum.errors} lỗi${sum.window ? ` (giây ${sum.window[0]}–${sum.window[1]} sau khi cắt mạng)` : ''}; mã trả về ${JSON.stringify(sum.byStatus)}`);
say(`khoảng KHÔNG GHI ĐƯỢC: ~${((firstOkAfter - lastOkBefore) / 1000).toFixed(0)} giây (từ lần ghi thành công cuối trước sự cố tới lần đầu sau)`);

// 4. Không mất vé
const kept = Number(sql(`SELECT count(*) FROM tickets t JOIN bookings b ON b.id = t.booking_id
  WHERE b.id IN (${confirmed.map((id) => `'${id}'`).join(',')}) AND b.status = 'PAID' AND t.status = 'VALID'`));
say(`5 đơn PAID trước sự cố → trong bản chính mới còn ${kept}/5 vé`);
assert.equal(kept, 5, 'không được mất vé đã báo PAID');

// 5. Bản chính cũ quay về làm bản phụ
const { ms: backMs } = await waitFor(async () => {
  const s = await stats().catch(() => null);
  const m = s?.infra?.postgres?.members.find((x) => x.name === old);
  return m && m.role !== 'leader' && m.state === 'streaming' && s.infra.postgres.primary === newPrimary;
}, { timeoutMs: 120000, everyMs: 1000, what: `${old} quay về làm bản phụ` });
const sEnd = await stats();
say(`${old} quay về làm bản phụ sau ${(backMs / 1000).toFixed(0)} giây: ${sEnd.infra.postgres.members.map((m) => `${m.name} ${m.role}/${m.state}`).join(', ')}`);
say(`pg_rewind trong log ${old}: ${/rewind/i.test(docker('logs', '--since', '5m', `cds-${old}-pg`)) ? 'có (tự tua lại dữ liệu)' : 'không cần (đã khớp)'}`);

const results = await Promise.all(bookings.map((b) => waitBooking(b.token, b.id, { timeoutMs: 120000 })));
const byStatus = results.reduce((m, x) => ({ ...m, [x.status]: (m[x.status] || 0) + 1 }), {});
say(`${bookings.length} đơn tạo trong lúc chạy: ${JSON.stringify(byStatus)}`);
assert.ok(results.every((r) => r.status !== 'PENDING'));
const dup = Number(sql(`SELECT count(*) FROM (SELECT seat_id FROM tickets WHERE showtime_id = ${st.id} AND status = 'VALID' GROUP BY seat_id HAVING count(*) > 1) d`));
assert.equal(dup, 0);
await api(`/admin/showtimes/${st.id}/cancel`, { method: 'POST', token: admin });
await api('/admin/gateway', { method: 'PUT', token: admin, body: { mode: 'auto', delayMs: 800, hangMs: 30000 } });
console.log(`   ✅ Bản chính PostgreSQL mất mạng: ${newPrimary} tự lên thay, bản cũ tự hạ cấp (không 2 bản chính), không mất vé đã PAID, không bán trùng.`);
console.log('\nD11: xong.');
