// F1: tài khoản thật – đăng ký, đăng nhập, refresh token, đổi mật khẩu.
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const { pool } = require('../infra/db');
const { redis } = require('../infra/redis');
const config = require('../config');
const { HttpError, check } = require('../errors');
const { signAccessToken, revokeAccessTokens } = require('../middleware/auth');

const refreshKey = (t) => `refresh:${t}`;
const sessionsKey = (uid) => `sessions:${uid}`;
const REFRESH_TTL = () => config.refreshTokenDays * 86400;

const LOGIN_MAX_FAILS = 5;       // sai 5 lần trong 1 phút...
const LOGIN_LOCK_SECONDS = 300;  // ...thì khóa đăng nhập 5 phút

const publicUser = (u) => ({
  id: u.id, email: u.email, fullName: u.full_name, phone: u.phone, role: u.role,
  disabled: u.disabled, createdAt: u.created_at,
});

async function findByEmail(email) {
  const { rows } = await pool.query('SELECT * FROM users WHERE lower(email) = lower($1)', [email]);
  return rows[0] || null;
}

async function findById(id) {
  const { rows } = await pool.query('SELECT * FROM users WHERE id = $1', [id]);
  return rows[0] || null;
}

/** Phát cặp token mới. Refresh token lưu trên Redis để bản Booking nào cũng kiểm tra và thu hồi được. */
async function issueTokens(user) {
  const refreshToken = crypto.randomBytes(32).toString('base64url');
  await redis.multi()
    .set(refreshKey(refreshToken), user.id, 'EX', REFRESH_TTL())
    .sadd(sessionsKey(user.id), refreshToken)
    .expire(sessionsKey(user.id), REFRESH_TTL())
    .exec();
  return { accessToken: await signAccessToken(user), refreshToken, user: publicUser(user) };
}

async function register(body) {
  const email = check.email(body?.email);
  const password = check.password(body?.password);
  const fullName = check.str(body?.fullName, 'Họ tên', { min: 2, max: 60 });
  const phone = check.str(body?.phone, 'Số điện thoại', { optional: true, max: 20 });
  if (phone && !/^[0-9+ .-]{8,20}$/.test(phone)) throw new HttpError(400, 'Số điện thoại không hợp lệ');
  const hash = await bcrypt.hash(password, config.bcryptRounds);
  try {
    const { rows } = await pool.query(
      `INSERT INTO users (email, password_hash, full_name, phone) VALUES ($1, $2, $3, $4) RETURNING *`,
      [email, hash, fullName, phone]);
    return issueTokens(rows[0]);
  } catch (err) {
    if (err.code === '23505') throw new HttpError(409, 'Email này đã được đăng ký');
    throw err;
  }
}

async function login(body, ip) {
  const email = check.email(body?.email);
  const password = typeof body?.password === 'string' ? body.password : '';
  const lockKey = `loginlock:${email}`;
  const lockTtl = await redis.ttl(lockKey);
  if (lockTtl > 0) {
    throw new HttpError(429, `Đăng nhập sai quá nhiều lần. Thử lại sau ${Math.ceil(lockTtl / 60)} phút.`);
  }
  const user = await findByEmail(email);
  const ok = user && await bcrypt.compare(password, user.password_hash);
  if (!ok) {
    // Đếm trên Redis: đếm chung cho mọi bản Booking, nên đổi bản cũng không thoát được
    const failKey = `loginfail:${email}:${ip}`;
    const [[, fails]] = await redis.multi().incr(failKey).expire(failKey, 60).exec();
    if (fails >= LOGIN_MAX_FAILS) {
      await redis.multi().set(lockKey, '1', 'EX', LOGIN_LOCK_SECONDS).del(failKey).exec();
    }
    throw new HttpError(401, 'Email hoặc mật khẩu không đúng');
  }
  if (user.disabled) throw new HttpError(403, 'Tài khoản đã bị khóa. Liên hệ quản trị viên.');
  await redis.del(`loginfail:${email}:${ip}`);
  return issueTokens(user);
}

/** Đổi refresh token lấy cặp token mới (refresh token cũ bị hủy – xoay vòng). */
async function refresh(body) {
  const token = typeof body?.refreshToken === 'string' ? body.refreshToken : '';
  if (!token) throw new HttpError(401, 'Thiếu refresh token');
  // GETDEL nguyên tử: hai request refresh cùng lúc chỉ một cái thành công
  const userId = await redis.getdel(refreshKey(token));
  if (!userId) throw new HttpError(401, 'Phiên đăng nhập đã hết hạn, hãy đăng nhập lại', { code: 'REFRESH_INVALID' });
  await redis.srem(sessionsKey(userId), token);
  const user = await findById(userId);
  if (!user || user.disabled) throw new HttpError(403, 'Tài khoản đã bị khóa');
  return issueTokens(user);
}

async function logout(body) {
  const token = typeof body?.refreshToken === 'string' ? body.refreshToken : '';
  if (!token) return;
  const userId = await redis.getdel(refreshKey(token));
  if (userId) await redis.srem(sessionsKey(userId), token);
}

/** Thu hồi mọi phiên của một người dùng (đăng xuất khắp nơi). */
async function revokeAllSessions(userId) {
  const tokens = await redis.smembers(sessionsKey(userId));
  const m = redis.multi().del(sessionsKey(userId));
  tokens.forEach((t) => m.del(refreshKey(t)));
  await m.exec();
  await revokeAccessTokens(userId);
}

async function me(userId) {
  const u = await findById(userId);
  if (!u) throw new HttpError(404, 'Không tìm thấy tài khoản');
  return publicUser(u);
}

async function updateProfile(userId, body) {
  const fullName = check.str(body?.fullName, 'Họ tên', { min: 2, max: 60 });
  const phone = check.str(body?.phone, 'Số điện thoại', { optional: true, max: 20 });
  if (phone && !/^[0-9+ .-]{8,20}$/.test(phone)) throw new HttpError(400, 'Số điện thoại không hợp lệ');
  const { rows } = await pool.query(
    'UPDATE users SET full_name = $2, phone = $3 WHERE id = $1 RETURNING *', [userId, fullName, phone]);
  return publicUser(rows[0]);
}

/** Đổi mật khẩu → đăng xuất mọi nơi khác, trả về phiên mới cho thiết bị hiện tại. */
async function changePassword(userId, body) {
  const u = await findById(userId);
  if (!u || !(await bcrypt.compare(String(body?.oldPassword || ''), u.password_hash))) {
    throw new HttpError(400, 'Mật khẩu hiện tại không đúng');
  }
  const password = check.password(body?.newPassword, 'Mật khẩu mới');
  await pool.query('UPDATE users SET password_hash = $2 WHERE id = $1', [userId, await bcrypt.hash(password, config.bcryptRounds)]);
  await revokeAllSessions(userId);
  return issueTokens(u); // token mới có iat >= mốc thu hồi nên vẫn hợp lệ
}

/**
 * Tạo tài khoản admin đầu tiên (và tài khoản demo) khi khởi động.
 * Cả 3 bản Booking cùng chạy hàm này lúc khởi động: ON CONFLICT DO NOTHING trên email
 * (UNIQUE trong database) nên chỉ một bản tạo được, không bị trùng.
 */
async function bootstrapUsers() {
  const accounts = [{ email: config.adminEmail, password: config.adminPassword, name: 'Quản trị viên', role: 'admin' }];
  if (config.seedDemoUsers) {
    accounts.push(
      { email: 'staff@cinema.local', password: 'staff123', name: 'Nhân viên soát vé', role: 'staff' },
      { email: 'an@cinema.local', password: '123456', name: 'Nguyễn Văn An', role: 'customer' },
      { email: 'binh@cinema.local', password: '123456', name: 'Trần Thị Bình', role: 'customer' },
    );
  }
  for (const a of accounts) {
    const exists = await findByEmail(a.email);
    if (exists) continue;
    await pool.query(
      `INSERT INTO users (email, password_hash, full_name, role) VALUES ($1, $2, $3, $4)
       ON CONFLICT ((lower(email))) DO NOTHING`,
      [a.email, await bcrypt.hash(a.password, config.bcryptRounds), a.name, a.role]);
  }
}

module.exports = {
  register, login, refresh, logout, me, updateProfile, changePassword,
  revokeAllSessions, bootstrapUsers, publicUser, findById,
};
