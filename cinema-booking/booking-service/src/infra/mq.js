const amqp = require('amqplib');
const config = require('../config');

// Hai hàng đợi bền vững, mỗi hàng đợi có dead-letter queue riêng:
//   payments → thanh toán đơn mới       (DLQ: payments.dlq)
//   refunds  → hoàn tiền khi hủy vé (F5) (DLQ: refunds.dlq)
// Payment Worker khai báo y hệt; hai bên phải giống nhau từng tham số.
//
// GIAI ĐOẠN 3 – cụm RabbitMQ 3 nút, QUORUM QUEUE: mỗi tin được ghi lên đa số nút (2/3) theo Raft rồi
// mới xác nhận (publisher confirm) cho bên gửi. Leader của queue chết → 2 nút còn lại bầu leader mới.
// Chết 2/3 nút → queue ngừng nhận tin (không xác nhận) chứ không nhận rồi làm mất: chọn C thay vì A.
// Khi đó đơn vẫn được nhận nhờ OUTBOX (giai đoạn 2): job nằm trong PostgreSQL, relay gửi khi cụm hồi phục.
//
// Kết nối: thử lần lượt các nút trong AMQP_URLS. Mất kết nối → NỐI LẠI ngay trong process sang nút
// khác (trước đây process.exit(1) → Docker khởi động lại → mọi WebSocket đang nối vào bản đó bị ngắt).
const DLX = 'payments.dlx';
const QUEUES = ['payments', 'refunds'];
const QUORUM = { 'x-queue-type': 'quorum' };

let conn = null;
let channel = null;
let currentUrl = null;
let closing = false;
let reconnecting = null;

const host = (url) => url.replace(/^amqps?:\/\/[^@]*@/, '').replace(/\/.*$/, '');
const log = (...a) => console.log(`[${config.serverName}] [mq]`, ...a);

async function assertTopology(ch) {
  await ch.assertExchange(DLX, 'direct', { durable: true });
  for (const q of QUEUES) {
    await ch.assertQueue(`${q}.dlq`, { durable: true, arguments: QUORUM });
    await ch.bindQueue(`${q}.dlq`, DLX, `${q}.dlq`);
    await ch.assertQueue(q, {
      durable: true, deadLetterExchange: DLX, deadLetterRoutingKey: `${q}.dlq`, arguments: QUORUM,
    });
  }
}

/** Thử nối lần lượt từng nút, bắt đầu từ một nút khác nhau cho mỗi bản Booking (chia đều tải). */
async function connectAny() {
  const urls = config.amqpUrls;
  const start = [...config.serverName].reduce((a, c) => a + c.charCodeAt(0), 0) % urls.length;
  let lastErr;
  for (let i = 0; i < urls.length; i++) {
    const url = urls[(start + i) % urls.length];
    try {
      const c = await amqp.connect(url, { timeout: 3000 });
      return { c, url };
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new Error('Không có địa chỉ RabbitMQ nào');
}

async function open() {
  const { c, url } = await connectAny();
  c.on('error', (err) => log('lỗi kết nối:', err.message));
  c.on('close', () => {
    if (conn !== c) return;
    conn = null;
    channel = null;
    if (closing) return;
    log(`mất kết nối tới ${host(url)} → nối lại sang nút khác`);
    reconnect();
  });
  const ch = await c.createConfirmChannel();
  ch.on('error', (err) => log('lỗi kênh:', err.message));
  ch.on('close', () => { if (channel === ch) channel = null; if (!closing && conn === c) c.close().catch(() => {}); });
  await assertTopology(ch);
  conn = c;
  channel = ch;
  currentUrl = url;
  log(`đã nối ${host(url)}`);
}

function reconnect() {
  if (reconnecting) return reconnecting;
  reconnecting = (async () => {
    for (let i = 1; !closing; i++) {
      try {
        await open();
        return;
      } catch (err) {
        if (i === 1 || i % 10 === 0) log(`chưa nối lại được (lần ${i}): ${err.message}`);
        await new Promise((r) => setTimeout(r, Math.min(500 * i, 3000)));
      }
    }
  })().finally(() => { reconnecting = null; });
  return reconnecting;
}

/** Lần đầu lúc khởi động: phải nối được trong ~60 giây, không thì báo lỗi để Docker khởi động lại */
async function connectMq() {
  for (let i = 1; ; i++) {
    try {
      await open();
      return;
    } catch (err) {
      if (i >= 30) throw err;
      log(`chưa kết nối được RabbitMQ (lần ${i}): ${err.message}`);
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
}

const withTimeout = (p, ms, what) => Promise.race([
  p, new Promise((_, rej) => setTimeout(() => rej(new Error(`${what}: quá ${ms} ms`)), ms)),
]);

/**
 * Gửi job và chờ RabbitMQ xác nhận (publisher confirm = đã ghi lên đa số nút của quorum queue).
 * Chỉ outbox gọi hàm này. Hết thời gian chờ (cụm mất đa số) → báo lỗi, outbox sẽ gửi lại sau.
 */
function publish(queue, job, messageId) {
  if (!channel) return Promise.reject(new Error('Chưa kết nối RabbitMQ'));
  const ch = channel;
  return withTimeout(new Promise((resolve, reject) => {
    ch.sendToQueue(queue, Buffer.from(JSON.stringify(job)), {
      persistent: true,                 // RabbitMQ ghi xuống đĩa, khởi động lại không mất
      contentType: 'application/json',
      messageId,
      correlationId: job.requestId || undefined,   // giai đoạn 4: correlation ID trong thuộc tính tin nhắn
    }, (err) => (err ? reject(err) : resolve()));
  }), config.publishTimeoutMs, 'RabbitMQ chưa xác nhận');
}

async function queueInfo() {
  if (!channel) throw new Error('Chưa kết nối RabbitMQ');
  const ch = channel;
  const [p, pd, r, rd] = await withTimeout(Promise.all([
    ch.checkQueue('payments'), ch.checkQueue('payments.dlq'),
    ch.checkQueue('refunds'), ch.checkQueue('refunds.dlq'),
  ]), 1500, 'checkQueue');
  return {
    pending: p.messageCount, consumers: p.consumerCount, deadLetters: pd.messageCount,
    refundsPending: r.messageCount, refundDeadLetters: rd.messageCount,
    connectedTo: currentUrl ? host(currentUrl) : null,
  };
}

/** S5: health check – kênh RabbitMQ còn mở không */
async function mqHealthy() {
  if (!channel) throw new Error('đang nối lại');
  await channel.checkQueue('payments');
  return true;
}

const mqConnectedTo = () => (channel && currentUrl ? host(currentUrl) : null);

async function closeMq() {
  closing = true;
  await channel?.close().catch(() => {});
  await conn?.close().catch(() => {});
}

module.exports = { connectMq, publish, queueInfo, mqHealthy, mqConnectedTo, closeMq };
