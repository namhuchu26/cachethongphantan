// TRACING PHÂN TÁN (giai đoạn 4, hạng mục 7) – OpenTelemetry, gửi về Jaeger.
//
// Một lượt đặt vé đi qua nhiều tiến trình trên nhiều máy: Nginx → Booking (Redis, PostgreSQL) →
// RabbitMQ → Worker (Redis, cổng thanh toán, PostgreSQL) → Socket.IO. Log của từng tiến trình riêng lẻ
// không nối được với nhau. OpenTelemetry gắn một trace id cho thao tác, truyền nó qua header HTTP và
// header tin nhắn RabbitMQ, nên Jaeger vẽ lại được CẢ hành trình với thời gian của từng bước.
//
// Chỉ bật khi có OTEL_EXPORTER_OTLP_ENDPOINT (bản cụm đặt sẵn; bản một máy không có → không tốn gì).
// File này phải được nạp TRƯỚC mọi thư viện khác (nó vá express, pg, ioredis, amqplib… lúc require).
if (process.env.OTEL_EXPORTER_OTLP_ENDPOINT) {
  const { NodeSDK } = require('@opentelemetry/sdk-node');
  const { getNodeAutoInstrumentations } = require('@opentelemetry/auto-instrumentations-node');
  const { OTLPTraceExporter } = require('@opentelemetry/exporter-trace-otlp-http');
  const { resourceFromAttributes } = require('@opentelemetry/resources');
  const { ATTR_SERVICE_NAME, ATTR_SERVICE_INSTANCE_ID } = require('@opentelemetry/semantic-conventions');

  const sdk = new NodeSDK({
    // Không tự dò thêm thuộc tính: bộ dò mặc định ghi đè service.instance.id bằng một UUID ngẫu nhiên,
    // trong khi ta muốn thấy tên bản (booking-may1, worker-may2…) trên Jaeger.
    autoDetectResources: false,
    resource: resourceFromAttributes({
      [ATTR_SERVICE_NAME]: process.env.OTEL_SERVICE_NAME || 'cinemads',
      [ATTR_SERVICE_INSTANCE_ID]: process.env.SERVER_NAME || process.env.WORKER_NAME || process.env.LISTENER_NAME || 'local',
    }),
    traceExporter: new OTLPTraceExporter(),
    instrumentations: [getNodeAutoInstrumentations({
      // Bỏ những thứ quá nhiều và không có ích cho việc lần theo một đơn
      '@opentelemetry/instrumentation-fs': { enabled: false },
      '@opentelemetry/instrumentation-dns': { enabled: false },
      '@opentelemetry/instrumentation-net': { enabled: false },
      '@opentelemetry/instrumentation-http': {
        ignoreIncomingRequestHook: (req) => /^\/(health|metrics)/.test(req.url || ''),
        requireParentforOutgoingSpans: true,
      },
      // fetch chạy ngầm (hỏi Patroni mỗi 5 giây, Management API…) → chỉ ghi khi nằm trong một trace
      '@opentelemetry/instrumentation-undici': { requireParentforSpans: true },
      // Mỗi middleware Express một span thì quá vụn; chỉ giữ span của route
      '@opentelemetry/instrumentation-express': { ignoreLayersType: ['middleware', 'request_handler'] },
      // Lệnh Redis / SQL chạy ngầm (nhịp tim, relay, bầu leader…) không thuộc thao tác nào của khách →
      // chỉ ghi khi nằm TRONG một trace (request HTTP hoặc job RabbitMQ), để Jaeger không ngập rác.
      '@opentelemetry/instrumentation-ioredis': { requireParentSpan: true },
      '@opentelemetry/instrumentation-pg': { requireParentSpan: true },
    })],
  });
  sdk.start();
  process.on('SIGTERM', () => { sdk.shutdown().catch(() => {}); });
}
