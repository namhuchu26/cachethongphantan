// CỔNG THANH TOÁN GIẢ LẬP (F7) – đóng vai ngân hàng / ví điện tử bên thứ ba.
//
// Mọi lệnh đều có idempotency key: gửi lại cùng key → trả lại đúng kết quả cũ,
// không trừ / hoàn tiền lần thứ hai. Có API hỏi lại trạng thái theo key, để bên gọi
// xử lý được trường hợp "gọi bị timeout, không biết tiền đã bị trừ chưa".
//
// Chế độ (admin chọn trong trang quản trị khi demo):
//   auto    – thành công, trừ khi rơi vào tỉ lệ từ chối / treo đã cấu hình
//   success – luôn thành công
//   decline – luôn từ chối thẻ (hoàn tiền thì vẫn thành công)
//   hang    – trừ tiền THÀNH CÔNG nhưng giữ câu trả lời rất lâu (bên gọi sẽ timeout)
//   refund_fail – thanh toán bình thường nhưng mọi lệnh hoàn tiền bị từ chối
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');

const PORT = Number(process.env.PORT || 4000);
const STATE_FILE = process.env.STATE_FILE || '/data/state.json';

const state = {
  control: { mode: 'auto', delayMs: 800, declineRate: 0, hangRate: 0, hangMs: 30000 },
  charges: {}, // idempotencyKey → bản ghi
  refunds: {},
};

// Lưu trạng thái xuống đĩa để khởi động lại vẫn nhớ các giao dịch (giữ đúng idempotency)
function load() {
  try { Object.assign(state, JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'))); } catch { /* lần đầu */ }
}
let saveTimer = null;
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    fs.mkdir(path.dirname(STATE_FILE), { recursive: true }, () => {
      fs.writeFile(STATE_FILE, JSON.stringify(state), () => {});
    });
  }, 200);
}
load();

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const newId = (p) => `${p}_${crypto.randomBytes(6).toString('hex')}`;
const log = (...a) => console.log(new Date().toISOString(), ...a);

function decide() {
  const c = state.control;
  if (c.mode === 'success' || c.mode === 'refund_fail') return 'succeeded';
  if (c.mode === 'decline') return 'declined';
  if (c.mode === 'hang') return 'hang';
  const r = Math.random();
  if (r < c.declineRate) return 'declined';
  if (r < c.declineRate + c.hangRate) return 'hang';
  return 'succeeded';
}

const app = express();
app.use(express.json());

app.get('/health', (_req, res) => res.json({ ok: true }));

// ---------- Trừ tiền ----------
app.post('/charges', async (req, res) => {
  const { idempotencyKey: key, amount, reference } = req.body || {};
  if (!key || !Number.isInteger(amount) || amount < 0) return res.status(400).json({ error: 'Thiếu idempotencyKey hoặc amount' });
  const existing = state.charges[key];
  if (existing) {
    log(`[charge] ${key}: gửi lại → trả kết quả cũ (${existing.status}), KHÔNG trừ lần nữa`);
    return res.json(existing);
  }
  const outcome = decide();
  // Ghi nhận giao dịch TRƯỚC khi trả lời: ở chế độ treo, tiền đã trừ nhưng bên gọi không nhận được trả lời
  const rec = {
    id: newId('ch'), idempotencyKey: key, amount, reference, refunded: 0,
    status: outcome === 'declined' ? 'declined' : 'succeeded', createdAt: new Date().toISOString(),
  };
  state.charges[key] = rec;
  save();
  log(`[charge] ${key}: ${rec.status} ${amount}đ${outcome === 'hang' ? ' (TREO – chờ rồi mới trả lời)' : ''}`);
  await sleep(outcome === 'hang' ? state.control.hangMs : state.control.delayMs);
  res.json(rec);
});
app.get('/charges/:key', (req, res) => {
  const rec = state.charges[req.params.key];
  return rec ? res.json(rec) : res.status(404).json({ error: 'Không có giao dịch với key này' });
});

// ---------- Hoàn tiền ----------
app.post('/refunds', async (req, res) => {
  const { idempotencyKey: key, chargeId, amount } = req.body || {};
  if (!key || !chargeId || !Number.isInteger(amount)) return res.status(400).json({ error: 'Thiếu tham số hoàn tiền' });
  const existing = state.refunds[key];
  if (existing) {
    log(`[refund] ${key}: gửi lại → trả kết quả cũ (${existing.status})`);
    return res.json(existing);
  }
  const charge = Object.values(state.charges).find((c) => c.id === chargeId);
  if (!charge || charge.status !== 'succeeded') return res.status(422).json({ error: 'Không tìm thấy giao dịch đã thanh toán' });
  if (charge.refunded + amount > charge.amount) return res.status(422).json({ error: 'Số tiền hoàn vượt quá số đã thanh toán' });
  const failed = state.control.mode === 'refund_fail';
  const rec = {
    id: newId('rf'), idempotencyKey: key, chargeId, amount,
    status: failed ? 'failed' : 'succeeded', createdAt: new Date().toISOString(),
  };
  if (!failed) charge.refunded += amount;
  state.refunds[key] = rec;
  save();
  log(`[refund] ${key}: ${rec.status} ${amount}đ`);
  await sleep(state.control.delayMs);
  res.json(rec);
});
app.get('/refunds/:key', (req, res) => {
  const rec = state.refunds[req.params.key];
  return rec ? res.json(rec) : res.status(404).json({ error: 'Không có giao dịch với key này' });
});

// ---------- Điều khiển khi demo ----------
const MODES = ['auto', 'success', 'decline', 'hang', 'refund_fail'];
app.get('/control', (_req, res) => res.json(state.control));
app.put('/control', (req, res) => {
  const b = req.body || {};
  const c = { ...state.control };
  if (b.mode !== undefined) {
    if (!MODES.includes(b.mode)) return res.status(400).json({ error: 'Chế độ không hợp lệ' });
    c.mode = b.mode;
  }
  for (const [k, min, max] of [['delayMs', 0, 20000], ['hangMs', 1000, 120000]]) {
    if (b[k] !== undefined) {
      const n = Number(b[k]);
      if (!Number.isInteger(n) || n < min || n > max) return res.status(400).json({ error: `${k} không hợp lệ` });
      c[k] = n;
    }
  }
  for (const k of ['declineRate', 'hangRate']) {
    if (b[k] !== undefined) {
      const n = Number(b[k]);
      if (!(n >= 0 && n <= 1)) return res.status(400).json({ error: `${k} phải từ 0 đến 1` });
      c[k] = n;
    }
  }
  state.control = c;
  save();
  log('[control]', JSON.stringify(c));
  res.json(c);
});

app.get('/transactions', (_req, res) => {
  const all = [
    ...Object.values(state.charges).map((c) => ({ type: 'charge', ...c })),
    ...Object.values(state.refunds).map((r) => ({ type: 'refund', ...r })),
  ].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  res.json(all.slice(0, 100));
});

app.listen(PORT, () => log(`[payment-gateway] listening on :${PORT}`));
process.on('SIGTERM', () => process.exit(0));
