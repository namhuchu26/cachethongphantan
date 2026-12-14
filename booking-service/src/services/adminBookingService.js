// F4/F5: tra cứu đơn, admin hủy vé, thử hoàn tiền lại.
const { pool, tx } = require('../infra/db');
const outbox = require('./outbox');
const { HttpError } = require('../errors');
const { cancelBooking, loadBooking } = require('./bookingService');
const { audit } = require('./audit');

const STATUSES = ['PENDING', 'PAID', 'FAILED', 'CANCELLING', 'CANCELLED', 'REFUND_FAILED'];

async function searchBookings({ q = '', status = '', page = 1, pageSize = 30 }) {
  const params = [];
  const where = [];
  if (q) {
    params.push(`%${q}%`);
    where.push(`(b.code ILIKE $${params.length} OR u.email ILIKE $${params.length} OR u.full_name ILIKE $${params.length} OR b.id::text ILIKE $${params.length})`);
  }
  if (status && STATUSES.includes(status)) { params.push(status); where.push(`b.status = $${params.length}`); }
  params.push(pageSize, (page - 1) * pageSize);
  const { rows } = await pool.query(
    `SELECT b.id, b.status, b.total, b.code, b.created_at, b.error, b.cancel_reason, b.served_by,
            u.email, u.full_name, s.start_at, m.title, r.name AS room, array_length(b.seat_ids, 1) AS seat_count,
            rf.status AS refund_status, rf.error AS refund_error, count(*) OVER()::int AS total_count
       FROM bookings b JOIN users u ON u.id = b.user_id JOIN showtimes s ON s.id = b.showtime_id
       JOIN movies m ON m.id = s.movie_id JOIN rooms r ON r.id = s.room_id
       LEFT JOIN refunds rf ON rf.booking_id = b.id
      ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY b.created_at DESC LIMIT $${params.length - 1} OFFSET $${params.length}`, params);
  return { total: rows[0]?.total_count || 0, items: rows };
}

async function getBookingDetail(id) {
  const b = await loadBooking(id);
  if (!b) throw new HttpError(404, 'Không tìm thấy đơn');
  const { rows } = await pool.query('SELECT * FROM refunds WHERE booking_id = $1', [id]);
  return { ...b, refund: rows[0] || null };
}

async function adminCancel(actor, id, reason) {
  const r = await cancelBooking(id, actor, { enforceDeadline: false, reason: reason || 'Quản trị viên hủy' });
  await audit(actor, 'booking.cancel', 'booking', id, { reason });
  return r;
}

/** Hoàn tiền thất bại (REFUND_FAILED) → thử lại */
async function retryRefund(actor, id) {
  const entry = await tx(async (c) => {
    const { rows } = await c.query(
      `UPDATE bookings SET status = 'CANCELLING', updated_at = now() WHERE id = $1 AND status = 'REFUND_FAILED'
       RETURNING showtime_id`, [id]);
    if (!rows[0]) throw new HttpError(409, 'Chỉ thử lại được đơn đang ở trạng thái hoàn tiền thất bại');
    await c.query(`UPDATE refunds SET status = 'PENDING', error = NULL, updated_at = now() WHERE booking_id = $1`, [id]);
    return outbox.enqueue(c, 'refunds', `refund-${id}`, { bookingId: id, showtimeId: rows[0].showtime_id });
  });
  await outbox.publishNow(entry);
  await audit(actor, 'booking.retry_refund', 'booking', id);
}

module.exports = { searchBookings, getBookingDetail, adminCancel, retryRefund };
