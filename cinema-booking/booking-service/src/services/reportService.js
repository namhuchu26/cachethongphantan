// F6: báo cáo doanh thu.
//
// Định nghĩa (theo giờ Việt Nam):
//   Doanh thu gộp  = tổng tiền các vé đã thanh toán, tính theo ngày thanh toán (gồm cả vé sau đó bị hủy)
//   Hoàn tiền      = tổng tiền đã hoàn thành công, tính theo ngày hoàn
//   Doanh thu thuần = gộp − hoàn tiền
// Về sau (giai đoạn 4) các truy vấn tổng hợp này chạy trên replica để không làm chậm bản chính.
// Báo cáo đọc bản phụ (giai đoạn 4): số liệu trễ vài trăm ms không sao, đỡ tải cho bản chính
const { readPool: pool } = require('../infra/db');
const { check } = require('../errors');

const TZ = 'Asia/Ho_Chi_Minh';

// Ngày theo giờ Việt Nam (YYYY-MM-DD). Trước đây dùng toISOString() = ngày theo giờ UTC: từ 00:00 tới
// 07:00 sáng giờ Việt Nam, "hôm nay" theo UTC vẫn là hôm qua → báo cáo mặc định bỏ sót toàn bộ doanh
// thu của hôm nay (lộ ra khi CI chạy lúc 01:07 sáng giờ Việt Nam).
const vnDate = (d) => new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);

function range(query) {
  const to = query.to ? check.date(query.to, 'Đến ngày') : new Date();
  const from = query.from ? check.date(query.from, 'Từ ngày') : new Date(to.getTime() - 29 * 86400000);
  // Ngày người dùng chọn ("2026-12-15") giữ nguyên; mặc định tính theo giờ Việt Nam
  const day = (v, d) => (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : vnDate(d));
  return { from: day(query.from, from), to: day(query.to, to) };
}

async function report(query) {
  const { from, to } = range(query);
  const params = [from, to, TZ];
  const inRange = (col) => `(${col} AT TIME ZONE $3)::date BETWEEN $1::date AND $2::date`;

  const byDay = (await pool.query(
    `WITH days AS (SELECT generate_series($1::date, $2::date, interval '1 day')::date AS day),
     paid AS (SELECT (b.paid_at AT TIME ZONE $3)::date AS day, sum(t.price)::bigint AS gross, count(t.id)::int AS tickets
                FROM bookings b JOIN tickets t ON t.booking_id = b.id
               WHERE b.paid_at IS NOT NULL AND ${inRange('b.paid_at')} GROUP BY 1),
     ref AS (SELECT (updated_at AT TIME ZONE $3)::date AS day, sum(amount)::bigint AS refunded, count(*)::int AS refunds
               FROM refunds WHERE status = 'SUCCEEDED' AND ${inRange('updated_at')} GROUP BY 1)
     SELECT d.day, coalesce(p.gross, 0)::bigint AS gross, coalesce(p.tickets, 0) AS tickets,
            coalesce(r.refunded, 0)::bigint AS refunded, coalesce(r.refunds, 0) AS refunds
       FROM days d LEFT JOIN paid p ON p.day = d.day LEFT JOIN ref r ON r.day = d.day ORDER BY d.day`, params)).rows;

  const byMovie = (await pool.query(
    `SELECT m.id, m.title,
            count(t.id) FILTER (WHERE t.status = 'VALID')::int AS tickets,
            coalesce(sum(t.price) FILTER (WHERE t.status = 'VALID'), 0)::bigint AS revenue,
            count(t.id) FILTER (WHERE t.status = 'CANCELLED')::int AS cancelled
       FROM bookings b JOIN tickets t ON t.booking_id = b.id
       JOIN showtimes s ON s.id = b.showtime_id JOIN movies m ON m.id = s.movie_id
      WHERE b.paid_at IS NOT NULL AND ${inRange('b.paid_at')}
      GROUP BY m.id ORDER BY revenue DESC`, params)).rows;

  const byShowtime = (await pool.query(
    `SELECT s.id, s.start_at, s.status, m.title, r.name AS room,
            (SELECT count(*)::int FROM seats se WHERE se.room_id = s.room_id AND se.type <> 'broken') AS capacity,
            count(t.id) FILTER (WHERE t.status = 'VALID')::int AS sold,
            coalesce(sum(t.price) FILTER (WHERE t.status = 'VALID'), 0)::bigint AS revenue,
            count(t.id) FILTER (WHERE t.checked_in_at IS NOT NULL)::int AS checked_in
       FROM showtimes s JOIN movies m ON m.id = s.movie_id JOIN rooms r ON r.id = s.room_id
       LEFT JOIN tickets t ON t.showtime_id = s.id
      WHERE ${inRange('s.start_at')}
      GROUP BY s.id, m.title, r.name ORDER BY s.start_at`, params)).rows
    .map((s) => ({ ...s, occupancy: s.capacity ? s.sold / s.capacity : 0 }));

  const gross = byDay.reduce((a, d) => a + Number(d.gross), 0);
  const refunded = byDay.reduce((a, d) => a + Number(d.refunded), 0);
  const totals = {
    gross, refunded, net: gross - refunded,
    tickets: byDay.reduce((a, d) => a + d.tickets, 0),
    refunds: byDay.reduce((a, d) => a + d.refunds, 0),
  };
  return { from, to, totals, byDay, byMovie, byShowtime };
}

function toCsv(rep) {
  const esc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const lines = [['Mã suất', 'Phim', 'Phòng', 'Giờ chiếu', 'Trạng thái', 'Sức chứa', 'Đã bán', 'Lấp đầy (%)', 'Đã soát', 'Doanh thu (VND)'].map(esc).join(',')];
  rep.byShowtime.forEach((s) => lines.push([
    s.id, s.title, s.room, new Date(s.start_at).toLocaleString('vi-VN', { timeZone: TZ }), s.status,
    s.capacity, s.sold, (s.occupancy * 100).toFixed(1), s.checked_in, s.revenue,
  ].map(esc).join(',')));
  return `﻿${lines.join('\r\n')}\r\n`; // BOM để Excel đọc đúng tiếng Việt
}

module.exports = { report, toCsv };
