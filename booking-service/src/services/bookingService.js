// Thanh toán, Vé của tôi (F2), hủy vé (F5).
const { pool, tx } = require('../infra/db');
const { redis } = require('../infra/redis');
const outbox = require('./outbox');
const config = require('../config');
const { getSettings } = require('./settings');
const { HttpError } = require('../errors');
const { getShowtime, seatLabel, seatPrice, seatLock, assertBookable } = require('./catalogService');
const { getHold } = require('./holdService');
const { qrText, qrSvg } = require('./ticketService');
const metrics = require('../metrics');

function toDto(b, tickets = []) {
  return {
    id: b.id, status: b.status, showtimeId: b.showtime_id, seatIds: b.seat_ids,
    total: b.total, code: b.code, error: b.error, servedBy: b.served_by,
    createdAt: b.created_at, paidAt: b.paid_at, cancelledAt: b.cancelled_at, cancelReason: b.cancel_reason, tickets,
  };
}

const posterUrl = (r) => (r.has_poster ? `/api/movies/${r.movie_id}/poster?v=${r.poster_version}` : null);

async function findByIdempotencyKey(key) {
  const { rows } = await pool.query('SELECT * FROM bookings WHERE idempotency_key = $1', [key]);
  return rows[0] || null;
}

async function createBooking(user, holdToken, idempotencyKey, requestId = null) {
  if (!idempotencyKey || String(idempotencyKey).length > 100) throw new HttpError(400, 'Thiếu header Idempotency-Key');
  if (!holdToken) throw new HttpError(400, 'Thiếu holdToken');

  // IDEMPOTENCY: gửi lại cùng một key → trả lại đúng đơn cũ, không tạo đơn mới
  const existing = await findByIdempotencyKey(idempotencyKey);
  if (existing) {
    if (existing.user_id !== user.id) throw new HttpError(409, 'Idempotency-Key đã được dùng');
    return { booking: toDto(existing), duplicate: true };
  }

  const hold = await getHold(holdToken);
  if (!hold) throw new HttpError(409, 'Hết thời gian giữ ghế, vui lòng chọn lại');
  if (hold.userId !== user.id) throw new HttpError(403, 'Không phải ghế bạn đang giữ');
  const st = await getShowtime(hold.showtimeId);
  assertBookable(st);                                                    // S3

  // Đóng băng lượt giữ: từ giờ không thêm/bớt ghế được; danh sách ghế đọc trong cùng lệnh (S1)
  const frozen = await seatLock.holdFreeze({ token: holdToken, userId: user.id, idemKey: idempotencyKey });
  if (frozen.code === -1) throw new HttpError(409, 'Hết thời gian giữ ghế, vui lòng chọn lại');
  if (frozen.code === -2) throw new HttpError(409, 'Lượt giữ này đang được thanh toán');
  if (frozen.code !== 0 || frozen.seatIds.length === 0) throw new HttpError(409, 'Lượt giữ ghế không hợp lệ');
  const seatIds = frozen.seatIds;

  // Ghế vẫn thuộc về mình? Nếu đúng thì gia hạn để không hết hạn khi Worker đang xử lý.
  const { payExtend } = await getSettings();
  const stillMine = await seatLock.verifyAndExtend(hold.showtimeId, seatIds, `${user.id}:${holdToken}`, payExtend);
  if (!stillMine) throw new HttpError(409, 'Hết thời gian giữ ghế, vui lòng chọn lại');

  const total = seatIds.reduce((sum, id) => sum + seatPrice(st, st.seatById.get(id)), 0);
  // Hạng mục 1: đơn + job outbox trong CÙNG một transaction → có đơn là chắc chắn có job
  const created = await tx(async (c) => {
    const ins = await c.query(
      `INSERT INTO bookings (user_id, showtime_id, seat_ids, fence_tokens, hold_token, total, idempotency_key, served_by, request_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       ON CONFLICT (idempotency_key) DO NOTHING RETURNING *`,
      [user.id, hold.showtimeId, seatIds, frozen.fences, holdToken, total, idempotencyKey, config.serverName, requestId]);
    if (ins.rowCount === 0) return null;
    const booking = ins.rows[0];
    const job = {
      bookingId: booking.id, userId: user.id, showtimeId: hold.showtimeId, seatIds, holdToken,
      fenceTokens: frozen.fences,                       // hạng mục 3: Worker dùng để ghi vé có kiểm tra
      requestId,                                        // giai đoạn 4: correlation ID đi theo đơn
    };
    return { booking, entry: await outbox.enqueue(c, 'payments', booking.id, job) };
  });
  if (!created) {
    // Hai request cùng key đến gần như đồng thời: request kia đã tạo đơn trước
    return { booking: toDto(await findByIdempotencyKey(idempotencyKey)), duplicate: true };
  }

  // Demo hạng mục 1: "sập" ngay sau khi commit, TRƯỚC khi gửi RabbitMQ (chỉ khi ALLOW_CHAOS=1).
  // GETDEL nguyên tử → đúng một bản sập, đúng một lần cho mỗi lần bấm nút trên trang Vận hành.
  if (config.allowChaos && await redis.getdel('chaos:crash_after_insert')) {
    console.error(`[${config.serverName}] CHAOS: sập ngay sau khi ghi đơn ${created.booking.id}, chưa gửi RabbitMQ`);
    process.exit(1);
  }

  metrics.bookingsCreated.inc();
  console.log(`[${config.serverName}] rid=${requestId} đơn ${created.booking.id} PENDING ghế ${seatIds.join(',')} → outbox`);
  // Đường nhanh: gửi ngay. Lỗi cũng không sao – relay của bất kỳ bản nào sẽ gửi lại.
  await outbox.publishNow(created.entry);
  return { booking: toDto(created.booking), duplicate: false };
}

/** Thông tin đơn kèm phim, suất, ghế; withQr = kèm mã QR cho từng vé còn hiệu lực */
async function loadBooking(bookingId, { withQr = false } = {}) {
  const { rows } = await pool.query(
    `SELECT b.*, u.email, u.full_name, s.start_at, s.end_at, s.status AS showtime_status,
            r.name AS room, m.title, m.id AS movie_id, m.genre, m.poster_version, (m.poster IS NOT NULL) AS has_poster
       FROM bookings b JOIN users u ON u.id = b.user_id JOIN showtimes s ON s.id = b.showtime_id
       JOIN rooms r ON r.id = s.room_id JOIN movies m ON m.id = s.movie_id
      WHERE b.id = $1`, [bookingId]);
  const b = rows[0];
  if (!b) return null;
  const st = await getShowtime(b.showtime_id);
  const { rows: trows } = await pool.query(
    `SELECT t.id, t.seat_id, t.price, t.status, t.checked_in_at FROM tickets t
      WHERE t.booking_id = $1 ORDER BY t.seat_id`, [b.id]);
  const tickets = await Promise.all(trows.map(async (t) => {
    const valid = t.status === 'VALID' && b.status === 'PAID';
    return {
      id: t.id, seat: seatLabel(st.seatById.get(t.seat_id)), price: t.price, status: t.status,
      checkedInAt: t.checked_in_at,
      qr: withQr && valid ? await qrSvg(qrText(t.id)) : undefined,
      qrText: withQr && valid ? qrText(t.id) : undefined,
    };
  }));
  const cancelDeadline = new Date(new Date(b.start_at).getTime() - config.cancelBeforeHours * 3600000);
  return {
    ...toDto(b, tickets),
    seats: b.seat_ids.map((id) => seatLabel(st.seatById.get(id))),
    movie: b.title, movieId: b.movie_id, genre: b.genre, posterUrl: posterUrl(b), startAt: b.start_at, endAt: b.end_at, room: b.room,
    showtimeStatus: b.showtime_status, userId: b.user_id, customer: { email: b.email, fullName: b.full_name },
    cancelDeadline,
    canCancel: b.status === 'PAID' && Date.now() <= cancelDeadline.getTime()
      && !tickets.some((t) => t.checkedInAt),
  };
}

/** Dùng cho trang chọn ghế: theo dõi trạng thái đơn vừa đặt */
async function getBooking(user, bookingId) {
  const b = await loadBooking(bookingId);
  if (!b || (b.userId !== user.id && user.role !== 'admin')) throw new HttpError(404, 'Không tìm thấy đơn');
  return { ...b, tickets: b.tickets.map((t) => t.seat) };
}

// ---------- F2: Vé của tôi ----------
const SCOPES = {
  upcoming: `b.status IN ('PENDING','PAID','CANCELLING','REFUND_FAILED') AND s.end_at >= now()`,
  past: `b.status = 'PAID' AND s.end_at < now()`,
  cancelled: `b.status IN ('CANCELLED','FAILED')`,
};

async function listMyBookings(user, { scope = 'upcoming', page = 1, pageSize = 20 }) {
  const where = SCOPES[scope] || SCOPES.upcoming;
  const order = scope === 'upcoming' ? 's.start_at ASC' : 'b.created_at DESC';
  const { rows } = await pool.query(
    `SELECT b.id, b.status, b.total, b.code, b.seat_ids, b.created_at, b.error, b.showtime_id,
            s.start_at, r.name AS room, m.title, m.id AS movie_id, m.genre, m.poster_version, (m.poster IS NOT NULL) AS has_poster, count(*) OVER()::int AS total_count
       FROM bookings b JOIN showtimes s ON s.id = b.showtime_id
       JOIN rooms r ON r.id = s.room_id JOIN movies m ON m.id = s.movie_id
      WHERE b.user_id = $1 AND ${where}
      ORDER BY ${order} LIMIT $2 OFFSET $3`, [user.id, pageSize, (page - 1) * pageSize]);
  const items = await Promise.all(rows.map(async (b) => {
    const st = await getShowtime(b.showtime_id);
    return {
      id: b.id, status: b.status, total: b.total, code: b.code, createdAt: b.created_at, error: b.error,
      movie: b.title, movieId: b.movie_id, genre: b.genre, posterUrl: posterUrl(b), startAt: b.start_at, room: b.room,
      seats: b.seat_ids.map((id) => seatLabel(st.seatById.get(id))),
    };
  }));
  return { total: rows[0]?.total_count || 0, items };
}

async function getMyBooking(user, bookingId) {
  const b = await loadBooking(bookingId, { withQr: true });
  if (!b || b.userId !== user.id) throw new HttpError(404, 'Không tìm thấy đơn');
  return b;
}

// ---------- F5: hủy vé + hoàn tiền (Saga) ----------
// Bước 1 (ở đây, một transaction cục bộ): PAID → CANCELLING + tạo yêu cầu hoàn tiền, gửi job.
// Các bước sau do Worker làm: gọi cổng hoàn tiền → hủy vé, đơn CANCELLED → mở bán lại ghế.
async function cancelBooking(bookingId, actor, { enforceDeadline, reason }) {
  const result = await tx(async (c) => {
    const { rows } = await c.query(
      `SELECT b.*, s.start_at FROM bookings b JOIN showtimes s ON s.id = b.showtime_id
        WHERE b.id = $1 FOR UPDATE OF b`, [bookingId]);
    const b = rows[0];
    if (!b) throw new HttpError(404, 'Không tìm thấy đơn');
    if (enforceDeadline && b.user_id !== actor.id) throw new HttpError(404, 'Không tìm thấy đơn');
    if (b.status === 'CANCELLING' || b.status === 'CANCELLED') return { booking: b, already: true };
    if (b.status !== 'PAID') throw new HttpError(409, 'Chỉ hủy được đơn đã thanh toán');
    if (enforceDeadline) {
      const deadline = new Date(b.start_at).getTime() - config.cancelBeforeHours * 3600000;
      if (Date.now() > deadline) throw new HttpError(409, `Chỉ hủy được trước giờ chiếu ít nhất ${config.cancelBeforeHours} giờ`);
      const used = await c.query('SELECT 1 FROM tickets WHERE booking_id = $1 AND checked_in_at IS NOT NULL LIMIT 1', [b.id]);
      if (used.rowCount) throw new HttpError(409, 'Vé đã được soát, không hủy được');
    }
    await c.query(
      `UPDATE bookings SET status = 'CANCELLING', cancel_reason = $2, updated_at = now() WHERE id = $1`,
      [b.id, reason]);
    await c.query(
      `INSERT INTO refunds (booking_id, amount, requested_by) VALUES ($1, $2, $3)
       ON CONFLICT (booking_id) DO UPDATE SET status = 'PENDING', error = NULL, updated_at = now()`,
      [b.id, b.total, actor.id]);
    // Hạng mục 1: job hoàn tiền cũng đi qua outbox (cùng transaction với CANCELLING)
    const entry = await outbox.enqueue(c, 'refunds', `refund-${b.id}`, { bookingId: b.id, showtimeId: b.showtime_id });
    return { booking: b, already: false, entry };
  });
  if (!result.already) await outbox.publishNow(result.entry);
  return { id: bookingId, status: 'CANCELLING', already: result.already };
}

const cancelMyBooking = (user, bookingId) =>
  cancelBooking(bookingId, user, { enforceDeadline: true, reason: 'Khách hủy' });

module.exports = {
  createBooking, getBooking, listMyBookings, getMyBooking, cancelBooking, cancelMyBooking, loadBooking,
};
