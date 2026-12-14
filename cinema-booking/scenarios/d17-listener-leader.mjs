// KỊCH BẢN D17 – Expiry Listener: bầu leader bằng lease + quét đối chiếu (hạng mục 4).
//
//   node scenarios/d17-listener-leader.mjs
//
// Phần 1: docker kill bản đang là leader (chết đột ngột, không kịp trả lease) → đo thời gian
//         bản kia lên thay (phải ≤ lease 10 giây + chu kỳ gia hạn 3 giây).
// Phần 2: tắt CẢ HAI listener, để một ghế hết hạn (tin "hết hạn" của Redis mất luôn vì không ai
//         nghe), rồi bật lại → leader mới quét đối chiếu ngay và báo lại ghế đó.
import assert from 'node:assert/strict';
import { api, ok, login, register, makeShowtime, hold, docker, waitFor, topology, ADMIN, sleep } from '../tests/lib.mjs';

const say = (...a) => console.log('  ', ...a);
const admin = await login(ADMIN);
const topo = await topology(admin);
const LISTENERS = topo.listeners;
const stats = async () => ok(await api('/admin/stats', { token: admin }));
const leaderName = async () => (await stats()).nodes.find((n) => n.leader)?.name;

console.log('\n── Phần 1: leader chết đột ngột ──');
const { value: oldLeader } = await waitFor(leaderName, { timeoutMs: 15000, what: 'có leader' });
say(`leader hiện tại: ${oldLeader}`);
docker('kill', topo.container(oldLeader));
say(`docker kill ${topo.container(oldLeader)}`);
const t0 = Date.now();
const { value: newLeader } = await waitFor(async () => {
  const l = (await stats()).nodes.find((n) => n.leader && n.name !== oldLeader);
  return l?.name;
}, { timeoutMs: 20000, everyMs: 250, what: 'bản kia lên làm leader' });
const failoverMs = Date.now() - t0;
say(`${newLeader} lên làm leader sau ${(failoverMs / 1000).toFixed(1)} giây`);
assert.ok(failoverMs <= 14000, 'phải lên thay trong thời hạn lease (10 s) + chu kỳ gia hạn (3 s)');
docker('start', topo.container(oldLeader));
say(`bật lại ${oldLeader} → làm dự phòng`);

console.log('\n── Phần 2: cả hai listener cùng chết lúc ghế hết hạn ──');
const before = await stats();
const binh = await register('d17-binh');
const st = await makeShowtime(admin, 'D17');
ok(await api('/admin/hold-ttl', { method: 'PUT', token: admin, body: { seconds: 10 } }));
try {
  docker('stop', ...LISTENERS);
  say('đã tắt cả 2 Expiry Listener');
  ok(await hold(binh.token, st.id, [st.seatId('B4')]), 201);
  say('Bình giữ B4 (10 giây), chờ khóa hết hạn trong lúc không ai nghe…');
  await sleep(13000);
  docker('start', ...LISTENERS);
  say('bật lại 2 listener');
  const { ms } = await waitFor(async () => (await stats()).reconciled > before.reconciled,
    { timeoutMs: 20000, what: 'quét đối chiếu báo lại ghế' });
  const after = await stats();
  say(`sau ${(ms / 1000).toFixed(1)} giây leader mới báo lại ${after.reconciled - before.reconciled} ghế bị lỡ tin`);
  console.log('   ✅ Tin "hết hạn" bị mất (Pub/Sub không lưu) vẫn được bù nhờ quét đối chiếu.');
} finally {
  docker('start', ...LISTENERS);
  await api('/admin/hold-ttl', { method: 'PUT', token: admin, body: { seconds: before.settings.holdTtl } });
  await api(`/admin/showtimes/${st.id}/cancel`, { method: 'POST', token: admin });
}
console.log('\nD17: xong.');
