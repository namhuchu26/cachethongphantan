// Cấu hình đọc từ biến môi trường (xem docker-compose.yml)
const num = (v, d) => (v === undefined || v === '' ? d : Number(v));

module.exports = {
  port: num(process.env.PORT, 3000),
  serverName: process.env.SERVER_NAME || 'booking-local',
  // Giai đoạn 3: Redis qua Sentinel (danh sách "host:port,…"); không đặt thì nối thẳng REDIS_URL
  redisSentinels: process.env.REDIS_SENTINELS || '',
  redisMasterName: process.env.REDIS_MASTER_NAME || 'mymaster',
  redisPassword: process.env.REDIS_PASSWORD || undefined,
  redisUrl: process.env.REDIS_URL || 'redis://localhost:6380',
  databaseUrl: process.env.DATABASE_URL || 'postgres://cinema:cinema@localhost:5433/cinema',
  // Giai đoạn 4: cụm PostgreSQL do Patroni quản lý. Có PATRONI_URLS thì bỏ qua DATABASE_URL, tự tìm bản chính.
  patroniUrls: (process.env.PATRONI_URLS || '').split(',').map((u) => u.trim()).filter(Boolean),
  patroniSelf: process.env.PATRONI_SELF || '',     // Patroni trên chính máy này (hỏi trước, đọc bản phụ tại chỗ)
  selfIp: process.env.SELF_IP || '',
  dbUser: process.env.DB_USER || 'cinema',
  dbPassword: process.env.DB_PASSWORD || '',
  dbName: process.env.DB_NAME || 'cinema',
  // Giai đoạn 3: cụm RabbitMQ – danh sách URL cách nhau bởi dấu phẩy, thử lần lượt
  amqpUrls: (process.env.AMQP_URLS || process.env.AMQP_URL || 'amqp://cinema:cinema@localhost:5672').split(',').map((u) => u.trim()).filter(Boolean),
  // "IP=tên,IP=tên" – chỉ để trang Vận hành hiển thị tên dễ đọc thay cho IP
  infraNames: Object.fromEntries((process.env.INFRA_NAMES || '').split(',').filter(Boolean).map((p) => p.trim().split('='))),
  rabbitMgmtUser: process.env.RABBITMQ_MGMT_USER || 'cinema',
  rabbitMgmtPassword: process.env.RABBITMQ_MGMT_PASSWORD || 'cinema',
  publishTimeoutMs: num(process.env.PUBLISH_TIMEOUT_MS, 3000),     // chờ RabbitMQ xác nhận tối đa
  gatewayUrl: process.env.GATEWAY_URL || 'http://localhost:4000',

  // Xác thực (F1)
  jwtSecret: process.env.JWT_SECRET || 'dev-secret',
  accessTokenTtl: process.env.ACCESS_TOKEN_TTL || '15m',
  refreshTokenDays: num(process.env.REFRESH_TOKEN_DAYS, 7),
  bcryptRounds: num(process.env.BCRYPT_ROUNDS, 10),
  adminEmail: process.env.ADMIN_EMAIL || 'admin@cinema.local',
  adminPassword: process.env.ADMIN_PASSWORD || 'admin123',
  seedDemoUsers: process.env.SEED_DEMO_USERS !== '0',

  // Vé và QR (F3)
  qrSecret: process.env.QR_SECRET || 'dev-qr-secret',
  checkinEarlyMinutes: num(process.env.CHECKIN_EARLY_MINUTES, 120),

  // Quy tắc đặt vé
  defaultHoldTtl: num(process.env.HOLD_TTL_SECONDS, 300),
  maxSeatsPerHold: 8,
  paymentExtendSeconds: num(process.env.PAYMENT_EXTEND_SECONDS, 120), // gia hạn khóa khi bắt đầu thanh toán (đổi lúc chạy ở trang Vận hành)
  bookingCutoffMinutes: num(process.env.BOOKING_CUTOFF_MINUTES, 15), // S3: ngừng bán trước giờ chiếu
  cancelBeforeHours: num(process.env.CANCEL_BEFORE_HOURS, 2),        // F5: khách hủy trước giờ chiếu
  cleaningMinutes: num(process.env.CLEANING_MINUTES, 15),            // F4: dọn phòng giữa hai suất

  // Hạng mục 1: Outbox
  outboxRelayMs: num(process.env.OUTBOX_RELAY_MS, 2000),          // vòng relay chạy mỗi 2 giây
  outboxMinAgeSeconds: num(process.env.OUTBOX_MIN_AGE_SECONDS, 5), // chỉ gửi thay dòng cũ hơn 5 giây
  pendingTimeoutMinutes: num(process.env.PENDING_TIMEOUT_MINUTES, 10), // đơn PENDING quá lâu → FAILED
  allowChaos: process.env.ALLOW_CHAOS === '1',                     // cho phép nút "làm sập bản Booking" để demo

  // Hạng mục 2: giới hạn tốc độ (đếm chung trên Redis cho mọi bản)
  rateLimitHoldsPerSec: num(process.env.RATE_LIMIT_HOLDS_PER_SEC, 10),
  rateLimitBookingsPerSec: num(process.env.RATE_LIMIT_BOOKINGS_PER_SEC, 5),

  catalogCacheTtlMs: 60000, // F4: lưới an toàn nếu lỡ mất tin "catalog_changed"
  shutdownTimeoutMs: 10000, // S4: quá thời gian này thì thoát hẳn
};
