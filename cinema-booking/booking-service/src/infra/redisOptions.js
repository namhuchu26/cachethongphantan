// Cách nối Redis dùng chung cho Booking Server và unit test (giai đoạn 3, hạng mục 5).
//
// Có REDIS_SENTINELS → nối qua Sentinel: ioredis hỏi sentinel "master hiện tại là ai" rồi nối tới
// master đó. Master chết → Sentinel bầu master mới → ioredis tự hỏi lại và nối sang (thường 3–6 giây).
//   failoverDetector: ioredis đăng ký kênh +switch-master của sentinel nên biết NGAY khi master đổi,
//                     không phải chờ kết nối cũ báo lỗi.
//   reconnectOnError: master cũ bị hạ thành replica trả lỗi READONLY cho lệnh ghi → nối lại (hỏi
//                     sentinel lại) và GỬI LẠI lệnh đó (giá trị 2), thay vì báo lỗi cho khách.
//                     NOREPLICAS cũng vậy: master MỚI vừa được bầu chưa có replica nào đồng bộ xong
//                     (đo được tới ~9 giây khi replica phải đồng bộ toàn bộ) nên từ chối ghi theo
//                     min-replicas-to-write – chờ rồi gửi lại, tối đa ~15 giây (retryStrategy).
// Không có REDIS_SENTINELS → nối thẳng REDIS_URL (chạy thử trên máy, một Redis đơn).
const config = require('../config');

function parseSentinels(list) {
  return list.split(',').map((h) => h.trim()).filter(Boolean).map((h) => {
    const [host, port] = h.split(':');
    return { host, port: Number(port || 26379) };
  });
}

/** Trả về tham số cho `new Redis(...)` */
function redisArgs(extra = {}) {
  if (!config.redisSentinels) return [config.redisUrl, { password: config.redisPassword, ...extra }];
  return [{
    sentinels: parseSentinels(config.redisSentinels),
    name: config.redisMasterName,
    password: config.redisPassword,
    role: 'master',
    failoverDetector: true,
    reconnectOnError: (err) => (/^(READONLY|NOREPLICAS)/.test(err.message) ? 2 : false),
    retryStrategy: (times) => Math.min(times * 200, 1000),   // nối lại: 0,2 s, 0,4 s… tối đa 1 s
    ...extra,
  }];
}

module.exports = { redisArgs, parseSentinels };
