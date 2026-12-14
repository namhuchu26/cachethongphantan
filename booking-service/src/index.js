// Booking Server – chạy nhiều bản giống hệt nhau (booking-1, booking-2, booking-3) sau Nginx.
require('./tracing');                    // giai đoạn 4: OpenTelemetry – phải nạp TRƯỚC mọi thư viện khác
const http = require('http');
const crypto = require('crypto');
const { trace } = require('@opentelemetry/api');
const net = require('net');
const express = require('express');
const config = require('./config');
const { redis, closeRedis } = require('./infra/redis');
const { pool, closeDb } = require('./infra/db');
const { connectMq, mqHealthy, closeMq } = require('./infra/mq');
const { initRealtime, closeRealtime } = require('./realtime/socket');
const { startHeartbeat } = require('./services/adminService');
const { bootstrapUsers } = require('./services/authService');
const { startCatalogListener } = require('./services/catalogService');
const { startOutboxLoops } = require('./services/outbox');
const routes = require('./routes');
const metrics = require('./metrics');

let shuttingDown = false;

async function main() {
  // Bản cụm: lúc cả cụm mới khởi động, Patroni có thể chưa bầu xong bản chính → chờ tối đa ~2 phút
  for (let i = 1; ; i++) {
    try { await pool.query('SELECT 1'); break; } catch (err) {
      if (i >= 40) throw err;
      console.log(`[${config.serverName}] chưa kết nối được PostgreSQL (lần ${i}): ${err.message}`);
      await new Promise((r) => setTimeout(r, 3000));
    }
  }
  await connectMq();
  await bootstrapUsers();
  await startCatalogListener();

  const app = express();
  app.set('trust proxy', true);
  app.use(express.json({ limit: '200kb' }));

  // Giai đoạn 4 – CORRELATION ID: Nginx sinh X-Request-Id cho mỗi request; Booking ghi nó vào log,
  // vào đơn (bookings.request_id), vào job outbox và header tin RabbitMQ; Worker ghi lại cùng ID.
  // Tìm một ID trong log của mọi máy là thấy cả hành trình:  node scripts/trace.mjs <id>
  app.use((req, res, next) => {
    req.id = req.get('x-request-id') || crypto.randomUUID();
    res.set('X-Request-Id', req.id);
    const span = trace.getActiveSpan();
    if (span) {
      span.setAttribute('cinema.request_id', req.id);
      res.set('X-Trace-Id', span.spanContext().traceId);   // mở thẳng trace trên Jaeger
    }
    next();
  });
  app.use(metrics.httpMetrics);
  app.get('/metrics', async (_req, res) => {
    res.type(metrics.register.contentType).send(await metrics.register.metrics());
  });

  // Ghi tên server vào mọi response + đếm số request mỗi server (hiện trên dashboard)
  app.use((req, res, next) => {
    res.set('X-Served-By', config.serverName);
    // S4: đang tắt → bảo Nginx đóng kết nối keep-alive sau request này, để nó chuyển sang bản khác
    if (shuttingDown) res.set('Connection', 'close');
    if (req.path.startsWith('/api/')) redis.incr(`stats:requests:${config.serverName}`).catch(() => {});
    next();
  });

  // S5: health check thật – kiểm tra cả Redis, PostgreSQL, RabbitMQ.
  // Docker dùng nó để biết bản này đã sẵn sàng; đang tắt thì báo 503 để không nhận thêm việc.
  // Giai đoạn 3: RabbitMQ lỗi KHÔNG làm bản này "chết" – nhờ Outbox, đơn vẫn nhận được và job
  // được gửi khi cụm RabbitMQ hồi phục. Chỉ Redis + PostgreSQL là bắt buộc.
  app.get('/health', async (_req, res) => {
    const checks = {};
    const run = async (name, fn) => {
      try { await Promise.race([fn(), new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 1500))]); checks[name] = 'ok'; } catch (e) { checks[name] = e.message; }
    };
    await Promise.all([
      run('redis', () => redis.ping()),
      run('postgres', () => pool.query('SELECT 1')),
      run('rabbitmq', () => mqHealthy()),
    ]);
    const ok = !shuttingDown && checks.redis === 'ok' && checks.postgres === 'ok';
    const degraded = ok && checks.rabbitmq !== 'ok';
    res.status(ok ? 200 : 503).json({ ok, degraded, server: config.serverName, shuttingDown, checks });
  });
  app.use('/api', routes);

  app.use((err, _req, res, _next) => {
    if (err.type === 'entity.too.large') err = Object.assign(new Error('Dữ liệu gửi lên quá lớn'), { status: 413 });
    if (err.type === 'entity.parse.failed') err = Object.assign(new Error('JSON không hợp lệ'), { status: 400 });
    // Giai đoạn 3: Redis đang failover (master chết, Sentinel đang bầu master mới – vài giây)
    // Giai đoạn 4: PostgreSQL đang bầu bản chính mới (Patroni, ~30 giây) hoặc vừa mất kết nối tới bản chính
    if (!err.status && (/MaxRetriesPerRequest|Connection is closed|READONLY|ECONNREFUSED|ETIMEDOUT|EHOSTUNREACH|All sentinels are unreachable|NOREPLICAS|Connection terminated|Query read timeout|timeout exceeded when trying to connect|read-only transaction|bản chính PostgreSQL/.test(`${err.name} ${err.message}`)
        || ['NO_PRIMARY', '25006', '57P01', '57P02', '57P03'].includes(err.code))) {
      console.error(`[${config.serverName}] lỗi hạ tầng tạm thời:`, err.message);
      err = Object.assign(new Error('Hệ thống đang chuyển đổi máy chủ dữ liệu, vui lòng thử lại sau vài giây'), { status: 503 });
    }
    const status = err.status || 500;
    if (status >= 500) console.error(err);
    res.status(status).json({ error: err.message || 'Lỗi máy chủ', ...(err.extra || {}), server: config.serverName });
  });

  const server = http.createServer(app);
  // Phải lớn hơn thời gian Nginx giữ kết nối rảnh (60 giây), nếu không Node đóng kết nối
  // đúng lúc Nginx đang gửi request → lỗi "connection reset"
  server.keepAliveTimeout = 65000;
  server.headersTimeout = 66000;
  initRealtime(server);
  const heartbeat = startHeartbeat();
  const stopOutbox = startOutboxLoops();   // hạng mục 1: relay outbox + dọn đơn PENDING quá hạn
  server.listen(config.port, () => console.log(`[${config.serverName}] listening on :${config.port}`));

  // S4: TẮT ÊM. Trước đây nhận SIGTERM là thoát ngay → request đang xử lý (vd. đang thanh toán)
  // bị cắt, khách nhận lỗi 502. Nay: ngừng nhận kết nối mới, chờ request đang chạy xong
  // (tối đa 10 giây), đóng WebSocket để trình duyệt tự nối sang bản khác, rồi mới thoát.
  const shutdown = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[${config.serverName}] ${signal}: đang tắt êm…`);
    clearInterval(heartbeat);
    await stopOutbox();
    await redis.del(`server:${config.serverName}`).catch(() => {});
    const force = setTimeout(() => { console.log('quá thời gian chờ, thoát'); process.exit(0); }, config.shutdownTimeoutMs);
    force.unref();
    // 1. Đóng WebSocket → trình duyệt tự nối lại sang bản Booking khác.
    // 2. Ngừng nhận kết nối TCP mới (Nginx bị từ chối kết nối → chuyển request sang bản khác, an toàn
    //    vì request chưa được gửi). Gọi thẳng net.Server#close thay vì http.Server#close: bản http
    //    (Node 19+) tự CẮT các kết nối nó coi là "rảnh", kể cả kết nối Nginx vừa gửi request tới mà
    //    Node chưa kịp đọc → Nginx nhận "connection reset" và không được gửi lại POST → khách nhận 502.
    // 3. Kết nối đang mở vẫn được phục vụ nốt (kèm Connection: close) rồi tự đóng. Kết nối rảnh
    //    Nginx tự bỏ sau keepalive_timeout (4 giây, xem nginx.conf) – trước mốc ép thoát 10 giây.
    const t0 = Date.now();
    closeRealtime();
    await new Promise((resolve) => net.Server.prototype.close.call(server, resolve));
    console.log(`[${config.serverName}] mọi kết nối đã đóng sau ${Date.now() - t0} ms`);
    await closeMq();
    await closeDb().catch(() => {});
    await closeRedis();
    console.log(`[${config.serverName}] đã tắt`);
    process.exit(0);
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

main().catch((err) => {
  console.error('Startup failed:', err.message);
  process.exit(1);
});
