// KỊCH BẢN D16 – "Người đang giữ khóa hợp lệ luôn thắng" (hạng mục 3: ghim khóa + fencing token).
//
//   node scenarios/d16-fencing.mjs            # chạy cả hai chế độ: TẮT fencing rồi BẬT fencing
//
// Diễn biến (giống demo D5, nhưng lâu hơn thời gian giữ ghế):
//   1. Tắt cả 2 Payment Worker. An giữ ghế A1 và bấm Thanh toán → đơn nằm trong hàng đợi.
//   2. Chờ khóa của An hết hạn (giữ 10 giây + gia hạn 5 giây). Bình giữ A1 – hợp lệ, vì ghế
//      đang trống và chưa có vé.
//   3. Bật lại Worker → Worker xử lý đơn của An (đến trước).
//   4. Bình thanh toán.
// Kết quả mong đợi:
//   TẮT fencing: Worker chỉ dựa vào UNIQUE → An (khóa đã hết hạn) lấy mất ghế, bị trừ tiền;
//                Bình – người đang giữ khóa hợp lệ – thua.
//   BẬT fencing: Worker GHIM khóa trước khi trừ tiền → ghế đang là của Bình → đơn An FAILED
//                ngay, KHÔNG bị trừ tiền; Bình thanh toán → PAID.
import assert from 'node:assert/strict';
import { api, ok, login, register, makeShowtime, hold, pay, waitBooking, docker, waitFor, topology, ADMIN, sleep } from '../tests/lib.mjs';

let WORKERS = [];
const say = (...a) => console.log('  ', ...a);

async function charged(admin, bookingId) {
  const tx = ok(await api('/admin/gateway/transactions', { token: admin }));
  return tx.some((t) => t.type === 'charge' && t.idempotencyKey === `charge-${bookingId}` && t.status === 'succeeded');
}

async function round(admin, fencing) {
  console.log(`\n── Chế độ: fencing ${fencing ? 'BẬT' : 'TẮT'} ──`);
  ok(await api('/admin/fencing', { method: 'PUT', token: admin, body: { enabled: fencing } }));
  const an = await register(`d16-an-${fencing ? 'bat' : 'tat'}`);
  const binh = await register(`d16-binh-${fencing ? 'bat' : 'tat'}`);
  const st = await makeShowtime(admin, `D16 ${fencing ? 'bat' : 'tat'}`);
  const A1 = st.seatId('A1');

  docker('stop', ...WORKERS);
  say('đã tắt cả 2 Payment Worker');
  try {
    const hAn = ok(await hold(an.token, st.id, [A1]), 201);
    const bAn = ok(await pay(an.token, hAn.holdToken), 202);
    say(`An giữ A1 và thanh toán → đơn ${bAn.id.slice(0, 8)} ${bAn.status} (nằm trong hàng đợi)`);

    const { ms } = await waitFor(async () => {
      const s = ok(await api(`/showtimes/${st.id}/seats`, { token: binh.token })).seats.find((x) => x.id === A1);
      return s.status === 'free';
    }, { timeoutMs: 40000, what: 'khóa của An hết hạn' });
    say(`sau ${(ms / 1000).toFixed(0)} giây khóa của An hết hạn, A1 hiện trống`);
    const hBinh = ok(await hold(binh.token, st.id, [A1]), 201);
    say('Bình giữ A1 (hợp lệ)');

    docker('start', ...WORKERS);
    say('bật lại Worker');
    const rAn = await waitBooking(an.token, bAn.id, { timeoutMs: 60000 });
    say(`đơn An → ${rAn.status}${rAn.error ? ` (${rAn.error})` : ''}; An bị trừ tiền: ${await charged(admin, bAn.id) ? 'CÓ' : 'KHÔNG'}`);

    const pB = await pay(binh.token, hBinh.holdToken);
    let rBinh;
    if (pB.status === 202) rBinh = await waitBooking(binh.token, pB.data.id, { timeoutMs: 30000 });
    say(`Bình thanh toán → ${rBinh ? rBinh.status : `${pB.status} ${pB.data?.error}`}`);

    if (fencing) {
      assert.equal(rAn.status, 'FAILED', 'fencing BẬT: đơn của An (khóa hết hạn) phải thất bại');
      assert.match(rAn.error, /Hết thời gian giữ ghế/);
      assert.equal(await charged(admin, bAn.id), false, 'An không bị trừ tiền');
      assert.equal(rBinh?.status, 'PAID', 'Bình – người giữ khóa hợp lệ – phải mua được');
      console.log('   ✅ Người đang giữ khóa hợp lệ (Bình) thắng, An không mất tiền.');
    } else {
      assert.equal(rAn.status, 'PAID', 'fencing TẮT: An lấy được ghế dù khóa đã hết hạn');
      assert.notEqual(rBinh?.status, 'PAID', 'fencing TẮT: Bình thua');
      console.log('   ⚠  Không fencing: An (khóa đã hết hạn) lấy mất ghế của Bình. UNIQUE chỉ chặn bán trùng, không biết ai đáng được ghế.');
    }
  } finally {
    docker('start', ...WORKERS);
    await api(`/admin/showtimes/${st.id}/cancel`, { method: 'POST', token: admin });
  }
}

const admin = await login(ADMIN);
WORKERS = (await topology(admin)).workers;
const before = ok(await api('/admin/stats', { token: admin })).settings;
ok(await api('/admin/gateway', { method: 'PUT', token: admin, body: { mode: 'success', delayMs: 200 } }));
ok(await api('/admin/hold-ttl', { method: 'PUT', token: admin, body: { seconds: 10 } }));
ok(await api('/admin/pay-extend', { method: 'PUT', token: admin, body: { seconds: 5 } }));
try {
  await round(admin, false);
  await round(admin, true);
} finally {
  await api('/admin/hold-ttl', { method: 'PUT', token: admin, body: { seconds: before.holdTtl } });
  await api('/admin/pay-extend', { method: 'PUT', token: admin, body: { seconds: before.payExtend } });
  await api('/admin/fencing', { method: 'PUT', token: admin, body: { enabled: true } });
  await api('/admin/gateway', { method: 'PUT', token: admin, body: { mode: 'auto', delayMs: 800, hangMs: 30000 } });
  await sleep(100);
}
console.log('\nD16: xong.');
