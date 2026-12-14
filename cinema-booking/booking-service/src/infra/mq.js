const amqp = require('amqplib');
const config = require('../config');

// Hai hàng đợi bền vững, mỗi hàng đợi có dead-letter queue riêng:
//   payments → thanh toán đơn mới       (DLQ: payments.dlq)
//   refunds  → hoàn tiền khi hủy vé (F5) (DLQ: refunds.dlq)
// Payment Worker khai báo y hệt; hai bên phải giống nhau từng tham số.
const DLX = 'payments.dlx';
const QUEUES = ['payments', 'refunds'];

let conn = null;
let channel = null;

async function assertTopology(ch) {
  await ch.assertExchange(DLX, 'direct', { durable: true });
  for (const q of QUEUES) {
    await ch.assertQueue(`${q}.dlq`, { durable: true });
    await ch.bindQueue(`${q}.dlq`, DLX, `${q}.dlq`);
    await ch.assertQueue(q, { durable: true, deadLetterExchange: DLX, deadLetterRoutingKey: `${q}.dlq` });
  }
}

async function connectWithRetry() {
  for (let i = 1; ; i++) {
    try {
      return await amqp.connect(config.amqpUrl);
    } catch (err) {
      if (i >= 30) throw err;
      console.log(`[mq] chưa kết nối được RabbitMQ (lần ${i}): ${err.message}`);
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
}

let closing = false;
async function connectMq() {
  conn = await connectWithRetry();
  // Mất kết nối RabbitMQ → thoát để Docker khởi động lại (restart: unless-stopped)
  conn.on('close', () => {
    if (closing) return;
    console.error('[mq] connection closed, exiting');
    process.exit(1);
  });
  conn.on('error', (err) => console.error('[mq]', err.message));
  channel = await conn.createConfirmChannel();
  await assertTopology(channel);
}

function publish(queue, job, messageId) {
  if (!channel) return Promise.reject(new Error('Chưa kết nối RabbitMQ'));
  return new Promise((resolve, reject) => {
    channel.sendToQueue(queue, Buffer.from(JSON.stringify(job)), {
      persistent: true,                 // RabbitMQ ghi xuống đĩa, khởi động lại không mất
      contentType: 'application/json',
      messageId,
    }, (err) => (err ? reject(err) : resolve()));
  });
}

const publishPayment = (job) => publish('payments', job, job.bookingId);
const publishRefund = (job) => publish('refunds', job, `refund-${job.bookingId}`);

async function queueInfo() {
  const [p, pd, r, rd] = await Promise.all([
    channel.checkQueue('payments'), channel.checkQueue('payments.dlq'),
    channel.checkQueue('refunds'), channel.checkQueue('refunds.dlq'),
  ]);
  return {
    pending: p.messageCount, consumers: p.consumerCount, deadLetters: pd.messageCount,
    refundsPending: r.messageCount, refundDeadLetters: rd.messageCount,
  };
}

/** S5: health check thật – kênh RabbitMQ còn mở không */
async function mqHealthy() {
  if (!channel) return false;
  await channel.checkQueue('payments');
  return true;
}

async function closeMq() {
  closing = true;
  await channel?.close().catch(() => {});
  await conn?.close().catch(() => {});
}

module.exports = { connectMq, publishPayment, publishRefund, queueInfo, mqHealthy, closeMq };
