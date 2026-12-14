// KỊCH BẢN D10 – Một máy bị CẮT MẠNG (phân vùng mạng thật), chỉ có ở bản cụm (giai đoạn 4).
//
//   BASE_URL=http://localhost:8081 node scenarios/d10-mat-mang.mjs [số máy]
//
// Mặc định cô lập máy đang giữ Redis master (máy "đầu não" nhất). Máy bị cô lập VẪN CHẠY – giống
// tailscale down: nó không liên lạc được với 2 máy kia, 2 máy kia cũng không gọi được nó.
// 1. 6 khách đặt vé liên tục qua Nginx của một máy KHÁC.
// 2. Cắt mạng máy X. Phía đa số (2 máy còn lại) phải tự bầu lại: Redis master mới (Sentinel 2/3),
//    leader queue mới (Raft 2/3), bản chính PostgreSQL mới nếu X đang giữ (Patroni + etcd 2/3).
// 3. Phía thiểu số KHÔNG được ghi (không split brain): Redis trên X từ chối ghi (min-replicas-to-write),
//    RabbitMQ trên X tự dừng (pause_minority), PostgreSQL trên X (nếu từng là bản chính) tự hạ xuống chỉ đọc.
// 4. Nối mạng lại → X quay về làm bản phụ ở mọi cụm. Không ghế nào có 2 vé, không đơn nào kẹt.
import assert from 'node:assert/strict';
import {
  api, ok, login, register, makeShowtime, docker, waitFor, waitBooking, sql, topology, ADMIN, sleep,
  setBase, machineBase, startTraffic, summarize, isolate, reconnect,
} from '../tests/lib.mjs';

const say = (...a) => console.log('  ', ...a);
const admin0 = await login(ADMIN);
if (!(await topology(admin0)).cluster) { console.log('D10 chỉ chạy trên bản cụm (node cluster/cum.mjs up).'); process.exit(0); }
const stats0 = ok(await api('/admin/stats', { token: admin0 }));
const X = Number(process.argv[2] || stats0.infra.redis.master.replace('may', ''));
const Y = X === 1 ? 2 : 1;                 // máy dùng để đặt vé trong lúc X bị cô lập
const roles = (s, m) => [
  s.infra.redis?.master === m && 'Redis master',
  s.infra.rabbitmq?.payments?.leader === m && 'leader queue payments',
  s.infra.postgres?.primary === m && 'PostgreSQL bản chính',
  s.nodes.find((n) => n.kind === 'listener' && n.leader)?.name.endsWith(m) && 'leader listener',
].filter(Boolean);

setBase(machineBase(Y));
const admin = await login(ADMIN);
const stats = async () => ok(await api('/admin/stats', { token: admin }));
say(`máy may${X} đang giữ: ${roles(stats0, `may${X}`).join(', ') || '(không giữ vai trò chính nào)'}`);
say(`đặt vé qua Nginx của may${Y} (${machineBase(Y)})`);

ok(await api('/admin/gateway', { method: 'PUT', token: admin, body: { mode: 'success', delayMs: 100 } }));
const st = await makeShowtime(admin, `D10 may${X}`, 300, Array.from({ length: 10 }, () => 'SSSSSSSSSS'));
const users = await Promise.all(Array.from({ length: 6 }, (_, i) => register(`d10-${i}`)));
const traffic = startTraffic({ st, users });
await sleep(4000);

const t0 = Date.now();
isolate(X);
say(`>>> CẮT MẠNG may${X}`);
try {
  // Ghi lại thời điểm TỪNG vai trò chuyển khỏi máy X (thời gian bầu lại của từng cụm)
  const movedAt = {};
  let statsFail = 0;
  const { value: s1, ms } = await waitFor(async () => {
    const q0 = Date.now();
    const s = await stats().catch(() => null);
    if (!s) { statsFail++; return null; }
    const t = ((Date.now() - t0) / 1000).toFixed(1);
    const checks = {
      'Redis master': s.infra.redis?.master && s.infra.redis.master !== `may${X}` && s.infra.redis.master,
      'leader queue': s.infra.rabbitmq?.payments?.leader && s.infra.rabbitmq.payments.leader !== `may${X}` && s.infra.rabbitmq.payments.leader,
      'PostgreSQL bản chính': s.infra.postgres?.primary && s.infra.postgres.primary !== `may${X}` && s.infra.postgres.primary,
    };
    for (const [k, v] of Object.entries(checks)) if (v && !movedAt[k]) movedAt[k] = `${v} (giây ${t}, trang thống kê trả lời trong ${Date.now() - q0} ms)`;
    return Object.values(checks).every(Boolean) ? s : null;
  }, { timeoutMs: 90000, everyMs: 500, what: 'phía đa số bầu lại mọi vai trò' });
  for (const [k, v] of Object.entries(movedAt)) say(`  ${k} → ${v}`);
  say(`sau ${(ms / 1000).toFixed(1)} giây phía đa số đã bầu lại đủ (trang thống kê lỗi/không trả lời ${statsFail} lần)`);
  await sleep(8000);

  // Phía thiểu số không được ghi
  let redisWrite;
  try { redisWrite = docker('exec', `cds-may${X}-redis`, 'redis-cli', 'set', 'd10:split-brain-test', '1'); } catch (e) { redisWrite = e.stdout || e.message; }
  say(`thử ghi vào Redis trên may${X} (bị cô lập): ${redisWrite.trim()}`);
  const role = docker('exec', `cds-may${X}-redis`, 'redis-cli', 'info', 'replication').match(/role:(\w+)/)[1];
  assert.ok(role !== 'master' || /NOREPLICAS/.test(redisWrite), 'Redis bị cô lập không được nhận ghi');
  const mqState = (() => { try { return docker('exec', `cds-may${X}-rabbitmq`, 'rabbitmq-diagnostics', '-q', 'is_running'); } catch (e) { return (e.stdout || e.message).trim(); } })();
  say(`RabbitMQ trên may${X}: ${/not running|paused/i.test(mqState) ? 'đã TỰ DỪNG (pause_minority)' : mqState.slice(0, 80)}`);
  const pgRole = JSON.parse(docker('exec', `cds-may${X}-pg`, 'curl', '-s', 'http://127.0.0.1:8008/patroni')).role;
  say(`PostgreSQL trên may${X}: vai trò Patroni tự báo = ${pgRole} (không phải bản chính → không có 2 bản chính)`);
  assert.notEqual(pgRole, 'primary', 'PostgreSQL bị cô lập không được tiếp tục làm bản chính');
} finally {
  reconnect(X);
  say(`>>> NỐI MẠNG LẠI may${X}`);
}
const tBack = Date.now();
await sleep(5000);
const { ops, bookings } = await traffic.stop();
const sum = summarize(ops, t0);
say(`lưu lượng: ${sum.total} request, ${sum.errors} lỗi${sum.window ? ` (từ ${sum.window[0]} đến ${sum.window[1]} giây sau khi cắt mạng)` : ''}, độ trễ lớn nhất ${sum.maxMs} ms`);
say(`mã trả về: ${JSON.stringify(sum.byStatus)}`);

// May X quay về làm bản phụ ở mọi cụm
const { ms: backMs } = await waitFor(async () => {
  const s = await stats().catch(() => null);
  const m = `may${X}`;
  return s && s.infra.redis?.nodes.some((n) => n.host === m && n.role === 'replica' && n.alive)
    && s.infra.rabbitmq?.nodes.find((n) => n.name === m)?.running
    && s.infra.rabbitmq.payments?.online.includes(m)
    && s.infra.postgres?.members.some((p) => p.name === m && p.role !== 'leader' && ['running', 'streaming'].includes(p.state));
}, { timeoutMs: 120000, everyMs: 1000, what: `may${X} quay về làm bản phụ` });
say(`may${X} đã quay về làm bản phụ ở Redis, RabbitMQ, PostgreSQL sau ${(backMs / 1000).toFixed(0)} giây kể từ khi nối mạng (${((Date.now() - tBack) / 1000).toFixed(0)} giây tổng)`);

const results = await Promise.all(bookings.map((b) => waitBooking(b.token, b.id, { timeoutMs: 120000 })));
const byStatus = results.reduce((m, x) => ({ ...m, [x.status]: (m[x.status] || 0) + 1 }), {});
say(`${bookings.length} đơn tạo trong lúc chạy: ${JSON.stringify(byStatus)}`);
assert.ok(results.every((r) => r.status !== 'PENDING'));
const dup = Number(sql(`SELECT count(*) FROM (SELECT seat_id FROM tickets WHERE showtime_id = ${st.id} AND status = 'VALID' GROUP BY seat_id HAVING count(*) > 1) d`));
say(`ghế có 2 vé hiệu lực: ${dup}`);
assert.equal(dup, 0);
await api(`/admin/showtimes/${st.id}/cancel`, { method: 'POST', token: admin });
await api('/admin/gateway', { method: 'PUT', token: admin, body: { mode: 'auto', delayMs: 800, hangMs: 30000 } });
console.log(`   ✅ Cắt mạng may${X}: phía đa số tự bầu lại, phía thiểu số không ghi được (không split brain), ${sum.errors} request lỗi, không bán trùng, không mất đơn.`);
console.log('\nD10: xong.');
