const Redis = require('ioredis');
const { redisArgs } = require('./redisOptions');

// Client chính cho lệnh thường, hai client cho Socket.IO Redis adapter (pub/sub),
// và một client riêng để nghe sự kiện "catalog_changed" (F4: vô hiệu hóa cache giữa các bản).
// Trong lúc failover lệnh được GIỮ LẠI và gửi khi đã nối sang master mới: thử lại tối đa 20 lần,
// giãn dần tới 1 giây/lần (~15 giây, đủ cho Sentinel bầu master mới ~4–6 giây). Giai đoạn 4 đo được:
// nếu chỉ cho 4 lần thử, khi tiến trình Redis chết mà máy vẫn sống (kết nối bị TỪ CHỐI ngay) thì 4 lần
// thử hết trong ~0,5 giây → khách nhận lỗi trước khi kịp có master mới. Quá 20 lần mới báo 503.
const redis = new Redis(...redisArgs({ maxRetriesPerRequest: 20 }));
const pubClient = redis.duplicate();
const subClient = redis.duplicate();
const eventSub = redis.duplicate();

const all = [redis, pubClient, subClient, eventSub];
for (const c of all) c.on('error', (err) => console.error('[redis]', err.message));

// Giai đoạn 3: sau khi giữ ghế, chờ tối đa 100 ms để ít nhất 1 replica nhận được khóa (WAIT 1 100).
// Redis nhân bản BẤT ĐỒNG BỘ: master chết ngay sau khi trả lời mà replica chưa kịp nhận thì khóa
// mất sau failover. WAIT thu hẹp (không xóa hẳn) khoảng này; lớp UNIQUE trong PostgreSQL vẫn chặn
// bán trùng. Không có replica (chạy một Redis đơn) thì trả về 0 ngay, không sao.
async function waitReplica(timeoutMs = 100) {
  try { return await redis.wait(1, timeoutMs); } catch { return 0; }
}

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

module.exports = { redis, pubClient, subClient, eventSub, closeRedis, redisNowMs, waitReplica };
