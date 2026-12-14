// Cấu hình dùng chung cho MỌI server, lưu trên Redis để đổi lúc chạy (phục vụ demo).
//   config:lock_enabled     bật/tắt khóa phân tán (demo D2)
//   config:hold_ttl         thời gian giữ ghế (giây)
//   config:fencing_enabled  bật/tắt ghim khóa + fencing token ở Worker (hạng mục 3, demo D16)
//   config:pay_extend       số giây gia hạn khóa khi bắt đầu thanh toán (hạ xuống để demo D16 nhanh)
const { redis } = require('../infra/redis');
const config = require('../config');

async function getSettings() {
  const [lock, ttl, fencing, payExtend] = await redis.mget(
    'config:lock_enabled', 'config:hold_ttl', 'config:fencing_enabled', 'config:pay_extend');
  return {
    lockEnabled: lock !== '0',                       // mặc định BẬT khóa
    holdTtl: ttl ? Number(ttl) : config.defaultHoldTtl,
    fencingEnabled: fencing !== '0',                 // mặc định BẬT fencing
    payExtend: payExtend ? Number(payExtend) : config.paymentExtendSeconds,
  };
}

async function setLockEnabled(enabled) {
  await redis.set('config:lock_enabled', enabled ? '1' : '0');
}

async function setHoldTtl(seconds) {
  await redis.set('config:hold_ttl', String(seconds));
}

async function setFencingEnabled(enabled) {
  await redis.set('config:fencing_enabled', enabled ? '1' : '0');
}

async function setPayExtend(seconds) {
  await redis.set('config:pay_extend', String(seconds));
}

module.exports = { getSettings, setLockEnabled, setHoldTtl, setFencingEnabled, setPayExtend };
