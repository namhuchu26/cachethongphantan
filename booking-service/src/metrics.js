// SỐ LIỆU CHO PROMETHEUS (giai đoạn 4, hạng mục 7). GET /metrics trên cổng 3000 của mỗi bản Booking.
// Trang Vận hành chỉ đếm vài con số trên Redis; Prometheus lưu theo THỜI GIAN nên thấy được biểu đồ
// request/giây, độ trễ p50/p95, lỗi theo mã, xung đột giữ ghế… của từng bản, trước – trong – sau sự cố.
const client = require('prom-client');
const config = require('./config');

const register = new client.Registry();
register.setDefaultLabels({ server: config.serverName });
client.collectDefaultMetrics({ register });           // CPU, RAM, event loop lag của tiến trình Node

const httpRequests = new client.Counter({
  name: 'cinema_http_requests_total', help: 'Số request API theo route, phương thức, mã trả về',
  labelNames: ['route', 'method', 'status'], registers: [register],
});
const httpDuration = new client.Histogram({
  name: 'cinema_http_request_duration_seconds', help: 'Thời gian xử lý request API',
  labelNames: ['route', 'method'], buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30],
  registers: [register],
});
const holds = new client.Counter({
  name: 'cinema_holds_total', help: 'Kết quả giữ ghế: ok | conflict (đã có người) | rate_limited (429)',
  labelNames: ['result'], registers: [register],
});
const bookingsCreated = new client.Counter({
  name: 'cinema_bookings_created_total', help: 'Số đơn thanh toán đã tạo (đã ghi vào PostgreSQL + outbox)',
  registers: [register],
});
const outboxRelayed = new client.Counter({
  name: 'cinema_outbox_relayed_total', help: 'Số job do vòng relay gửi thay (bản Booking khác đã chết trước khi gửi)',
  registers: [register],
});

/** Middleware: đếm và đo mọi request /api. Route dạng mẫu (/api/showtimes/:id/holds) để ít nhãn. */
function httpMetrics(req, res, next) {
  if (!req.path.startsWith('/api/')) return next();
  const end = httpDuration.startTimer();
  res.on('finish', () => {
    // req.baseUrl đã bị đặt lại khi response xong → tự thêm tiền tố để /api/admin/movies ≠ /api/movies
    const route = req.route ? `${req.originalUrl.startsWith('/api/admin/') ? '/api/admin' : '/api'}${req.route.path}` : 'khác';
    httpRequests.inc({ route, method: req.method, status: res.statusCode });
    end({ route, method: req.method });
  });
  next();
}

module.exports = { register, httpMetrics, holds, bookingsCreated, outboxRelayed };
