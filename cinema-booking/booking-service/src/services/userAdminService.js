// F4: quản lý người dùng – đổi vai, khóa/mở, đặt lại mật khẩu.
const bcrypt = require('bcryptjs');
const { pool, tx } = require('../infra/db');
const config = require('../config');
const { HttpError, check } = require('../errors');
const { publicUser, revokeAllSessions } = require('./authService');
const { audit } = require('./audit');

const ROLES = ['customer', 'staff', 'admin'];

async function listUsers({ q = '', role = '', page = 1, pageSize = 30 }) {
  const params = [];
  const where = [];
  if (q) { params.push(`%${q}%`); where.push(`(email ILIKE $${params.length} OR full_name ILIKE $${params.length} OR phone ILIKE $${params.length})`); }
  if (role) { params.push(role); where.push(`role = $${params.length}`); }
  const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
  params.push(pageSize, (page - 1) * pageSize);
  const { rows } = await pool.query(
    `SELECT u.*, (SELECT count(*)::int FROM bookings b WHERE b.user_id = u.id AND b.status = 'PAID') AS paid_bookings,
            count(*) OVER()::int AS total_count
       FROM users u ${w} ORDER BY created_at DESC LIMIT $${params.length - 1} OFFSET $${params.length}`, params);
  return { total: rows[0]?.total_count || 0, items: rows.map((u) => ({ ...publicUser(u), paidBookings: u.paid_bookings })) };
}

async function updateUser(actor, userId, body) {
  if (userId === actor.id) throw new HttpError(400, 'Không tự đổi vai hoặc tự khóa tài khoản của chính mình');
  const updated = await tx(async (c) => {
    const { rows } = await c.query('SELECT * FROM users WHERE id = $1 FOR UPDATE', [userId]);
    const u = rows[0];
    if (!u) throw new HttpError(404, 'Không tìm thấy người dùng');
    const role = body?.role === undefined ? u.role : body.role;
    if (!ROLES.includes(role)) throw new HttpError(400, 'Vai không hợp lệ');
    const disabled = body?.disabled === undefined ? u.disabled : Boolean(body.disabled);
    if (u.role === 'admin' && (role !== 'admin' || disabled)) {
      const { rows: [{ n }] } = await c.query(
        `SELECT count(*)::int AS n FROM users WHERE role = 'admin' AND NOT disabled AND id <> $1`, [userId]);
      if (n === 0) throw new HttpError(409, 'Phải còn ít nhất một quản trị viên đang hoạt động');
    }
    const { rows: [nu] } = await c.query(
      'UPDATE users SET role = $2, disabled = $3 WHERE id = $1 RETURNING *', [userId, role, disabled]);
    await audit(actor, 'user.update', 'user', userId,
      { email: u.email, from: { role: u.role, disabled: u.disabled }, to: { role, disabled } }, c);
    return { before: u, after: nu };
  });
  // Đổi vai hoặc khóa → thu hồi mọi phiên ngay, trên mọi bản Booking
  if (updated.before.role !== updated.after.role || updated.after.disabled) await revokeAllSessions(userId);
  return publicUser(updated.after);
}

async function resetPassword(actor, userId, body) {
  const password = check.password(body?.newPassword, 'Mật khẩu mới');
  const hash = await bcrypt.hash(password, config.bcryptRounds);
  const { rows } = await pool.query('UPDATE users SET password_hash = $2 WHERE id = $1 RETURNING email', [userId, hash]);
  if (!rows[0]) throw new HttpError(404, 'Không tìm thấy người dùng');
  await revokeAllSessions(userId);
  await audit(actor, 'user.reset_password', 'user', userId, { email: rows[0].email });
}

module.exports = { listUsers, updateUser, resetPassword };
