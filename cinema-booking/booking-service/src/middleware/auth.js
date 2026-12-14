// F1: xác thực bằng JWT sống ngắn (access token) + refresh token lưu trên Redis.
//
// JWT không trạng thái: bản Booking nào cũng tự kiểm tra được chữ ký, không cần hỏi ai.
// Nhược điểm: khó thu hồi. Vì vậy mỗi người dùng có một mốc "revoked_before:{userId}"
// trên Redis (dùng chung cho mọi bản). Token phát hành trước mốc đó bị từ chối ngay,
// nên khóa tài khoản / đổi vai / đổi mật khẩu có hiệu lực tức thì trên mọi bản.
const jwt = require('jsonwebtoken');
const config = require('../config');
const { redis } = require('../infra/redis');
const { HttpError } = require('../errors');

const revokedKey = (userId) => `revoked_before:${userId}`;

// iat chuẩn của JWT chỉ tính theo giây: token phát ra trong cùng giây với lúc thu hồi sẽ
// không phân biệt được trước/sau. Vì vậy thêm iatMs (mili giây).
// Lưu ý phân tán: so sánh này dựa trên đồng hồ của các bản Booking – lệch đồng hồ giữa các máy
// làm mốc thu hồi kém chính xác (xem hạng mục 4: đồng hồ chung).
function signAccessToken(user) {
  return jwt.sign({ sub: user.id, role: user.role, name: user.full_name, iatMs: Date.now() }, config.jwtSecret,
    { expiresIn: config.accessTokenTtl });
}

/** Giải mã + kiểm tra token; trả về { id, role, name } hoặc ném 401 */
async function verifyAccessToken(token) {
  let payload;
  try {
    payload = jwt.verify(token, config.jwtSecret);
  } catch (err) {
    throw new HttpError(401, err.name === 'TokenExpiredError' ? 'Phiên đăng nhập đã hết hạn' : 'Phiên đăng nhập không hợp lệ',
      { code: err.name === 'TokenExpiredError' ? 'TOKEN_EXPIRED' : 'TOKEN_INVALID' });
  }
  const revokedBefore = await redis.get(revokedKey(payload.sub));
  const issuedMs = payload.iatMs ?? payload.iat * 1000;
  if (revokedBefore && issuedMs < Number(revokedBefore)) {
    throw new HttpError(401, 'Phiên đăng nhập đã bị thu hồi, hãy đăng nhập lại', { code: 'TOKEN_REVOKED' });
  }
  return { id: payload.sub, role: payload.role, name: payload.name };
}

const bearer = (req) => {
  const header = req.get('authorization') || '';
  return header.startsWith('Bearer ') ? header.slice(7) : null;
};

/** Bắt buộc đăng nhập */
async function requireUser(req, _res, next) {
  try {
    const token = bearer(req);
    if (!token) throw new HttpError(401, 'Bạn cần đăng nhập', { code: 'NO_TOKEN' });
    req.user = await verifyAccessToken(token);
    next();
  } catch (err) {
    next(err);
  }
}

/** Không bắt buộc: có token hợp lệ thì gắn req.user, không thì bỏ qua */
async function optionalUser(req, _res, next) {
  const token = bearer(req);
  if (token) {
    try { req.user = await verifyAccessToken(token); } catch { /* xem như khách */ }
  }
  next();
}

/** Chỉ cho các vai được liệt kê (dùng sau requireUser) */
const requireRole = (...roles) => (req, _res, next) => {
  if (!req.user) return next(new HttpError(401, 'Bạn cần đăng nhập'));
  if (!roles.includes(req.user.role)) return next(new HttpError(403, 'Bạn không có quyền làm việc này'));
  next();
};

/** Thu hồi mọi access token đã phát cho người dùng (có hiệu lực ngay trên mọi bản Booking) */
async function revokeAccessTokens(userId) {
  // Lưu đủ lâu hơn thời gian sống của access token
  await redis.set(revokedKey(userId), String(Date.now()), 'EX', 24 * 3600);
}

module.exports = { signAccessToken, verifyAccessToken, requireUser, optionalUser, requireRole, revokeAccessTokens };
