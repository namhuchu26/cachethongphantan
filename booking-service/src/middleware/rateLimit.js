// HẠNG MỤC 2 – GIỚI HẠN TỐC ĐỘ PHÂN TÁN.
//
// Bộ đếm phải nằm trên Redis (dùng chung cho mọi bản Booking). Nếu mỗi bản tự đếm trong RAM,
// Nginx chia round-robin cho 3 bản → mỗi bản chỉ thấy 1/3 số request → người dùng được gấp 3
// lần hạn mức (và gấp N lần khi thêm máy).
//
// Cửa sổ cố định 1 giây, tính bằng giờ của Redis (lệnh TIME – đồng hồ chung, hạng mục 4) nên
// các bản trên máy lệch giờ vẫn đếm vào cùng một cửa sổ. INCR + EXPIRE trong một script Lua
// → nguyên tử, không bao giờ để lại bộ đếm không có hạn.
const { redis } = require('../infra/redis');
const { HttpError } = require('../errors');
const metrics = require('../metrics');

redis.defineCommand('rateHit', {
  numberOfKeys: 1,
  lua: `
local sec = redis.call('TIME')[1]
local k = KEYS[1] .. ':' .. sec
local n = redis.call('INCR', k)
if n == 1 then redis.call('EXPIRE', k, 2) end
return n`,
});

/**
 * rateLimit('holds', 10): mỗi người dùng tối đa 10 request/giây cho nhóm API này,
 * tính trên toàn hệ thống. Dùng sau requireUser. Vượt → 429 + Retry-After.
 */
function rateLimit(name, perSecond) {
  return async (req, res, next) => {
    if (!perSecond || perSecond <= 0) return next();
    try {
      const who = req.user ? req.user.id : (req.get('x-real-ip') || req.ip);
      const n = await redis.rateHit(`rl:${name}:${who}`);
      if (n > perSecond) {
        redis.incr('stats:rate_limited').catch(() => {});
        if (name === 'holds') metrics.holds.inc({ result: 'rate_limited' });
        res.set('Retry-After', '1');
        return next(new HttpError(429, `Thao tác quá nhanh (tối đa ${perSecond} lần/giây), hãy thử lại sau giây lát`));
      }
      next();
    } catch (err) {
      next(err);
    }
  };
}

module.exports = { rateLimit };
