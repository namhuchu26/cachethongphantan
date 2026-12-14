// F3: mã QR và soát vé.
//
// Nội dung QR = "CDS1.{ticketId}.{chữ ký}", chữ ký = HMAC-SHA256(ticketId) bằng khóa bí mật
// của hệ thống. Không có khóa thì không tạo được QR hợp lệ → không làm giả vé được.
//
// Soát vé: hai cửa soát (nối vào hai bản Booking khác nhau) quét cùng một vé cùng lúc.
// Không cần khóa phân tán: câu UPDATE có điều kiện "checked_in_at IS NULL" là một phép
// so sánh-và-ghi (compare-and-set) nguyên tử trong PostgreSQL, chỉ một cửa thắng.
const crypto = require('crypto');
const QRCode = require('qrcode');
const { pool } = require('../infra/db');
const config = require('../config');
const { HttpError } = require('../errors');

const PREFIX = 'CDS1';

const sign = (ticketId) => crypto.createHmac('sha256', config.qrSecret)
  .update(`ticket:${ticketId}`).digest('base64url').slice(0, 22);

const qrText = (ticketId) => `${PREFIX}.${ticketId}.${sign(ticketId)}`;

function qrSvg(text) {
  return QRCode.toString(text, { type: 'svg', margin: 1, errorCorrectionLevel: 'M', width: 200 });
}

function parse(code) {
  const m = /^CDS1\.(\d{1,10})\.([A-Za-z0-9_-]{22})$/.exec(String(code || '').trim());
  if (!m) return null;
  const expected = Buffer.from(sign(m[1]));
  const got = Buffer.from(m[2]);
  if (!crypto.timingSafeEqual(expected, got)) return null;
  return Number(m[1]);
}

async function checkin(code, staff) {
  const ticketId = parse(code);
  if (!ticketId) throw new HttpError(400, 'Vé giả hoặc mã QR không hợp lệ', { result: 'INVALID' });

  const { rows } = await pool.query(
    `SELECT t.id, t.status, t.checked_in_at, t.seat_id, se.row_label, se.col_no, b.status AS booking_status,
            b.code, u.full_name, s.start_at, s.end_at, s.status AS showtime_status, r.name AS room, m.title
       FROM tickets t JOIN bookings b ON b.id = t.booking_id JOIN users u ON u.id = b.user_id
       JOIN seats se ON se.id = t.seat_id JOIN showtimes s ON s.id = t.showtime_id
       JOIN rooms r ON r.id = s.room_id JOIN movies m ON m.id = s.movie_id
      WHERE t.id = $1`, [ticketId]);
  const t = rows[0];
  if (!t) throw new HttpError(404, 'Không tìm thấy vé', { result: 'NOT_FOUND' });
  const info = {
    ticketId: t.id, seat: `${t.row_label}${t.col_no}`, movie: t.title, room: t.room,
    startAt: t.start_at, customer: t.full_name, bookingCode: t.code,
  };
  if (t.status !== 'VALID' || t.booking_status !== 'PAID') {
    throw new HttpError(409, 'Vé đã bị hủy', { result: 'CANCELLED', ticket: info });
  }
  if (t.showtime_status !== 'scheduled') throw new HttpError(409, 'Suất chiếu đã bị hủy', { result: 'CANCELLED', ticket: info });
  const now = Date.now();
  const opensAt = new Date(t.start_at).getTime() - config.checkinEarlyMinutes * 60000;
  if (now < opensAt) {
    throw new HttpError(409, `Chưa tới giờ soát vé (mở từ ${config.checkinEarlyMinutes} phút trước giờ chiếu)`,
      { result: 'TOO_EARLY', ticket: info });
  }
  if (now > new Date(t.end_at).getTime()) throw new HttpError(409, 'Suất chiếu đã kết thúc', { result: 'EXPIRED', ticket: info });

  // Compare-and-set: chỉ đúng một request đổi được NULL → thời điểm soát
  const upd = await pool.query(
    `UPDATE tickets SET checked_in_at = now(), checked_in_by = $2
      WHERE id = $1 AND checked_in_at IS NULL RETURNING checked_in_at`, [ticketId, staff.id]);
  if (upd.rowCount === 0) {
    const { rows: [again] } = await pool.query('SELECT checked_in_at FROM tickets WHERE id = $1', [ticketId]);
    throw new HttpError(409, 'Vé đã được sử dụng', { result: 'USED', ticket: { ...info, checkedInAt: again.checked_in_at } });
  }
  return { result: 'OK', ticket: { ...info, checkedInAt: upd.rows[0].checked_in_at } };
}

module.exports = { qrText, qrSvg, checkin, sign };
