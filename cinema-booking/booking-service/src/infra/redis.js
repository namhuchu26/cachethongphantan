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

// Hạng mục 4 – MỘT ĐỒNG HỒ CHUNG. Các bản Booking chạy trên nhiều máy, đồng hồ mỗi máy lệch
// nhau vài trăm ms tới vài giây. Mọi mốc thời gian dùng chung giữa các bản (hết hạn lượt giữ,
// mốc thu hồi phiên…) lấy từ lệnh TIME của Redis – một nguồn giờ duy nhất, giống thuật toán
// Cristian (đồng hồ tập trung). Sai số chỉ còn bằng thời gian đi-về của một lệnh Redis (~1 ms).
async function redisNowMs() {
  const [sec, usec] = await redis.time();
  return Number(sec) * 1000 + Math.floor(Number(usec) / 1000);
}

async function closeRedis() {
  await Promise.allSettled(all.map((c) => c.quit()));
}

module.exports = { redis, pubClient, subClient, eventSub, closeRedis, redisNowMs };
