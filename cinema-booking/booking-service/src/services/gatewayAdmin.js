// F7: admin điều khiển cổng thanh toán giả lập (chọn kết quả khi demo).
// Cổng thanh toán đóng vai ngân hàng bên ngoài, không mở qua Nginx; Booking Server chuyển tiếp.
const config = require('../config');
const { HttpError } = require('../errors');

async function call(path, { method = 'GET', body } = {}) {
  let res;
  try {
    res = await fetch(`${config.gatewayUrl}${path}`, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(3000),
    });
  } catch {
    throw new HttpError(502, 'Không kết nối được cổng thanh toán');
  }
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new HttpError(res.status, data?.error || 'Cổng thanh toán báo lỗi');
  return data;
}

module.exports = {
  getControl: () => call('/control'),
  setControl: (body) => call('/control', { method: 'PUT', body }),
  transactions: () => call('/transactions'),
};
