const Redis = require('ioredis');
const config = require('../config');

// Client chính cho lệnh thường, hai client cho Socket.IO Redis adapter (pub/sub),
// và một client riêng để nghe sự kiện "catalog_changed" (F4: vô hiệu hóa cache giữa các bản).
const redis = new Redis(config.redisUrl, { maxRetriesPerRequest: 2 });
const pubClient = redis.duplicate();
const subClient = redis.duplicate();
const eventSub = redis.duplicate();

const all = [redis, pubClient, subClient, eventSub];
for (const c of all) c.on('error', (err) => console.error('[redis]', err.message));

async function closeRedis() {
  await Promise.allSettled(all.map((c) => c.quit()));
}

module.exports = { redis, pubClient, subClient, eventSub, closeRedis };
