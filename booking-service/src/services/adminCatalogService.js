// F4: quản trị phim, phòng chiếu + sơ đồ ghế, suất chiếu.
// Mọi lần ghi đều phát "catalog_changed" để các bản Booking khác xóa cache (xem catalogService).
const { pool, tx } = require('../infra/db');
const config = require('../config');
const { HttpError, check } = require('../errors');
const { publishCatalogChanged, movieDto } = require('./catalogService');
const { cancelBooking } = require('./bookingService');
const { audit } = require('./audit');
const realtime = require('../realtime/socket');

// ================= Phim =================
async function listMovies() {
  const { rows } = await pool.query(
    `SELECT m.id, m.title, m.genre, m.duration_min, m.description, m.hidden, m.poster_version,
            (m.poster IS NOT NULL) AS has_poster,
            (SELECT count(*)::int FROM showtimes s WHERE s.movie_id = m.id AND s.status = 'scheduled' AND s.start_at > now()) AS upcoming
       FROM movies m ORDER BY m.id DESC`);
  return rows.map((m) => ({ ...movieDto(m), hidden: m.hidden, upcomingShowtimes: m.upcoming }));
}

function movieInput(body) {
  return {
    title: check.str(body?.title, 'Tên phim', { max: 120 }),
    genre: check.str(body?.genre, 'Thể loại', { max: 60 }),
    durationMin: check.int(body?.durationMin, 'Thời lượng', { min: 1, max: 600 }),
    description: check.str(body?.description, 'Mô tả', { optional: true, max: 2000 }),
  };
}

async function createMovie(actor, body) {
  const m = movieInput(body);
  const { rows } = await pool.query(
    `INSERT INTO movies (title, genre, duration_min, description) VALUES ($1, $2, $3, $4) RETURNING id`,
    [m.title, m.genre, m.durationMin, m.description]);
  await audit(actor, 'movie.create', 'movie', rows[0].id, m);
  await publishCatalogChanged();
  return { id: rows[0].id };
}

async function updateMovie(actor, id, body) {
  const m = movieInput(body);
  const hidden = Boolean(body?.hidden);
  const { rowCount } = await pool.query(
    `UPDATE movies SET title = $2, genre = $3, duration_min = $4, description = $5, hidden = $6 WHERE id = $1`,
    [id, m.title, m.genre, m.durationMin, m.description, hidden]);
  if (!rowCount) throw new HttpError(404, 'Không tìm thấy phim');
  await audit(actor, 'movie.update', 'movie', id, { ...m, hidden });
  await publishCatalogChanged();
}

const POSTER_TYPES = ['image/png', 'image/jpeg', 'image/webp'];
async function uploadPoster(actor, id, buffer, mime) {
  if (!POSTER_TYPES.includes(mime)) throw new HttpError(400, 'Poster phải là ảnh PNG, JPEG hoặc WebP');
  if (!buffer || buffer.length === 0) throw new HttpError(400, 'Chưa chọn ảnh');
  if (buffer.length > 2 * 1024 * 1024) throw new HttpError(413, 'Ảnh tối đa 2 MB');
  const { rowCount } = await pool.query(
    `UPDATE movies SET poster = $2, poster_mime = $3, poster_version = poster_version + 1 WHERE id = $1`,
    [id, buffer, mime]);
  if (!rowCount) throw new HttpError(404, 'Không tìm thấy phim');
  await audit(actor, 'movie.poster', 'movie', id, { bytes: buffer.length, mime });
  await publishCatalogChanged();
}

// ================= Phòng chiếu + sơ đồ ghế =================
// Sơ đồ gửi lên dạng mảng chuỗi, mỗi chuỗi một hàng, mỗi ký tự một ô:
//   S = ghế thường, V = ghế VIP, X = ghế hỏng, . = lối đi (không có ghế)
const CELL = { S: 'standard', V: 'vip', X: 'broken' };
const CELL_BACK = { standard: 'S', vip: 'V', broken: 'X' };

function parseLayout(layout) {
  if (!Array.isArray(layout) || layout.length < 1 || layout.length > 26) throw new HttpError(400, 'Sơ đồ phải có 1–26 hàng');
  const cols = Math.max(...layout.map((r) => String(r).length));
  if (cols < 1 || cols > 40) throw new HttpError(400, 'Mỗi hàng có 1–40 cột');
  const seats = [];
  layout.forEach((row, r) => {
    [...String(row).toUpperCase()].forEach((ch, c) => {
      if (ch === '.') return;
      if (!CELL[ch]) throw new HttpError(400, `Ký tự "${ch}" không hợp lệ trong sơ đồ`);
      seats.push({ row: String.fromCharCode(65 + r), col: c + 1, type: CELL[ch] });
    });
  });
  if (seats.length === 0) throw new HttpError(400, 'Phòng phải có ít nhất một ghế');
  return { rows: layout.length, cols, seats };
}

async function insertSeats(c, roomId, seats) {
  await c.query(
    `INSERT INTO seats (room_id, row_label, col_no, type)
     SELECT $1, x.row_label, x.col_no, x.type
       FROM unnest($2::text[], $3::int[], $4::text[]) AS x(row_label, col_no, type)`,
    [roomId, seats.map((s) => s.row), seats.map((s) => s.col), seats.map((s) => s.type)]);
}

async function listRooms() {
  const { rows } = await pool.query(
    `SELECT r.id, r.name, r.rows, r.cols,
            count(se.id) FILTER (WHERE se.type <> 'broken')::int AS seats,
            count(se.id) FILTER (WHERE se.type = 'vip')::int AS vip,
            count(se.id) FILTER (WHERE se.type = 'broken')::int AS broken,
            EXISTS (SELECT 1 FROM tickets t JOIN showtimes s ON s.id = t.showtime_id WHERE s.room_id = r.id) AS has_tickets
       FROM rooms r LEFT JOIN seats se ON se.room_id = r.id
      GROUP BY r.id ORDER BY r.id`);
  return rows;
}

async function getRoom(id) {
  const { rows } = await pool.query('SELECT * FROM rooms WHERE id = $1', [id]);
  if (!rows[0]) throw new HttpError(404, 'Không tìm thấy phòng');
  const room = rows[0];
  const seats = (await pool.query('SELECT row_label, col_no, type FROM seats WHERE room_id = $1', [id])).rows;
  const grid = Array.from({ length: room.rows }, () => Array(room.cols).fill('.'));
  seats.forEach((s) => { grid[s.row_label.charCodeAt(0) - 65][s.col_no - 1] = CELL_BACK[s.type]; });
  const hasTickets = (await pool.query(
    'SELECT 1 FROM tickets t JOIN showtimes s ON s.id = t.showtime_id WHERE s.room_id = $1 LIMIT 1', [id])).rowCount > 0;
  return { ...room, layout: grid.map((r) => r.join('')), hasTickets };
}

async function createRoom(actor, body) {
  const name = check.str(body?.name, 'Tên phòng', { max: 60 });
  const { rows, cols, seats } = parseLayout(body?.layout);
  try {
    const id = await tx(async (c) => {
      const { rows: [room] } = await c.query(
        'INSERT INTO rooms (name, rows, cols) VALUES ($1, $2, $3) RETURNING id', [name, rows, cols]);
      await insertSeats(c, room.id, seats);
      await audit(actor, 'room.create', 'room', room.id, { name, rows, cols, seats: seats.length }, c);
      return room.id;
    });
    return { id };
  } catch (err) {
    if (err.code === '23505') throw new HttpError(409, 'Tên phòng đã tồn tại');
    throw err;
  }
}

async function updateRoom(actor, id, body) {
  const name = check.str(body?.name, 'Tên phòng', { max: 60 });
  try {
    await tx(async (c) => {
      const { rows } = await c.query('SELECT * FROM rooms WHERE id = $1 FOR UPDATE', [id]);
      if (!rows[0]) throw new HttpError(404, 'Không tìm thấy phòng');
      await c.query('UPDATE rooms SET name = $2 WHERE id = $1', [id, name]);
      if (body?.layout) {
        // Đã bán vé (kể cả vé đã hủy) trong phòng này thì không đổi sơ đồ được: vé trỏ tới mã ghế cũ
        const sold = await c.query(
          'SELECT 1 FROM tickets t JOIN showtimes s ON s.id = t.showtime_id WHERE s.room_id = $1 LIMIT 1', [id]);
        if (sold.rowCount) throw new HttpError(409, 'Phòng đã có vé được bán, không sửa sơ đồ ghế được');
        const { rows: r, cols, seats } = parseLayout(body.layout);
        await c.query('DELETE FROM seats WHERE room_id = $1', [id]);
        await c.query('UPDATE rooms SET rows = $2, cols = $3 WHERE id = $1', [id, r, cols]);
        await insertSeats(c, id, seats);
      }
      await audit(actor, 'room.update', 'room', id, { name, layoutChanged: Boolean(body?.layout) }, c);
    });
  } catch (err) {
    if (err.code === '23505') throw new HttpError(409, 'Tên phòng đã tồn tại');
    throw err;
  }
  await publishCatalogChanged();
}

// ================= Suất chiếu =================
async function listShowtimes({ from, to, movieId, roomId, includeCancelled }) {
  const params = [from || new Date(Date.now() - 86400000), to || new Date(Date.now() + 30 * 86400000)];
  const where = ['s.start_at >= $1', 's.start_at < $2'];
  if (movieId) { params.push(movieId); where.push(`s.movie_id = $${params.length}`); }
  if (roomId) { params.push(roomId); where.push(`s.room_id = $${params.length}`); }
  if (!includeCancelled) where.push(`s.status = 'scheduled'`);
  const { rows } = await pool.query(
    `SELECT s.id, s.start_at, s.end_at, s.price, s.vip_surcharge, s.status, s.movie_id, s.room_id,
            m.title, r.name AS room,
            (SELECT count(*)::int FROM tickets t WHERE t.showtime_id = s.id AND t.status = 'VALID') AS sold,
            (SELECT count(*)::int FROM seats se WHERE se.room_id = s.room_id AND se.type <> 'broken') AS capacity
       FROM showtimes s JOIN movies m ON m.id = s.movie_id JOIN rooms r ON r.id = s.room_id
      WHERE ${where.join(' AND ')} ORDER BY s.start_at`, params);
  return rows;
}

async function showtimeInput(c, body) {
  const movieId = check.int(body?.movieId, 'Phim', { min: 1 });
  const roomId = check.int(body?.roomId, 'Phòng', { min: 1 });
  const startAt = check.date(body?.startAt, 'Giờ chiếu');
  const price = check.int(body?.price, 'Giá vé', { min: 0, max: 10000000 });
  const vipSurcharge = check.int(body?.vipSurcharge ?? 20000, 'Phụ thu VIP', { min: 0, max: 10000000 });
  const { rows } = await c.query('SELECT duration_min FROM movies WHERE id = $1', [movieId]);
  if (!rows[0]) throw new HttpError(400, 'Phim không tồn tại');
  const room = await c.query('SELECT 1 FROM rooms WHERE id = $1', [roomId]);
  if (!room.rowCount) throw new HttpError(400, 'Phòng không tồn tại');
  const endAt = new Date(startAt.getTime() + (rows[0].duration_min + config.cleaningMinutes) * 60000);
  return { movieId, roomId, startAt, endAt, price, vipSurcharge };
}

// Lỗi 23P01 = vi phạm ràng buộc EXCLUDE (trùng lịch phòng) – database tự chặn
const overlapError = (err) => (err.code === '23P01'
  ? new HttpError(409, 'Phòng đã có suất chiếu khác trùng giờ (kể cả thời gian dọn phòng)') : err);

async function createShowtime(actor, body) {
  try {
    const id = await tx(async (c) => {
      const s = await showtimeInput(c, body);
      if (s.startAt.getTime() < Date.now()) throw new HttpError(400, 'Giờ chiếu phải ở tương lai');
      const { rows } = await c.query(
        `INSERT INTO showtimes (movie_id, room_id, start_at, end_at, price, vip_surcharge)
         VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
        [s.movieId, s.roomId, s.startAt, s.endAt, s.price, s.vipSurcharge]);
      await audit(actor, 'showtime.create', 'showtime', rows[0].id, s, c);
      return rows[0].id;
    });
    await publishCatalogChanged(id);
    return { id };
  } catch (err) { throw overlapError(err); }
}

async function updateShowtime(actor, id, body) {
  try {
    await tx(async (c) => {
      const { rows } = await c.query('SELECT * FROM showtimes WHERE id = $1 FOR UPDATE', [id]);
      const old = rows[0];
      if (!old) throw new HttpError(404, 'Không tìm thấy suất chiếu');
      if (old.status !== 'scheduled') throw new HttpError(409, 'Suất chiếu đã hủy');
      const s = await showtimeInput(c, body);
      const moved = s.movieId !== old.movie_id || s.roomId !== old.room_id
        || s.startAt.getTime() !== new Date(old.start_at).getTime();
      if (moved) {
        const sold = await c.query(`SELECT 1 FROM tickets WHERE showtime_id = $1 AND status = 'VALID' LIMIT 1`, [id]);
        if (sold.rowCount) throw new HttpError(409, 'Suất đã bán vé: chỉ đổi được giá. Muốn đổi giờ/phòng/phim hãy hủy suất.');
      }
      await c.query(
        `UPDATE showtimes SET movie_id = $2, room_id = $3, start_at = $4, end_at = $5, price = $6, vip_surcharge = $7
          WHERE id = $1`, [id, s.movieId, s.roomId, s.startAt, s.endAt, s.price, s.vipSurcharge]);
      await audit(actor, 'showtime.update', 'showtime', id,
        { from: { price: old.price, vip: old.vip_surcharge, start: old.start_at }, to: s }, c);
    });
  } catch (err) { throw overlapError(err); }
  await publishCatalogChanged(id);
}

/** Hủy suất chiếu: mọi đơn đã thanh toán được hủy + hoàn tiền (F5) */
async function cancelShowtime(actor, id) {
  const { rows } = await pool.query(
    `UPDATE showtimes SET status = 'cancelled' WHERE id = $1 AND status = 'scheduled' RETURNING id`, [id]);
  if (!rows[0]) throw new HttpError(409, 'Suất chiếu không tồn tại hoặc đã hủy');
  await publishCatalogChanged(id);
  const paid = (await pool.query(`SELECT id FROM bookings WHERE showtime_id = $1 AND status = 'PAID'`, [id])).rows;
  for (const b of paid) {
    await cancelBooking(b.id, actor, { enforceDeadline: false, reason: 'Suất chiếu bị hủy' });
  }
  await audit(actor, 'showtime.cancel', 'showtime', id, { refundedBookings: paid.length });
  realtime.toShowtime(id, 'showtime_cancelled', {});
  return { refundedBookings: paid.length };
}

module.exports = {
  listMovies, createMovie, updateMovie, uploadPoster,
  listRooms, getRoom, createRoom, updateRoom,
  listShowtimes, createShowtime, updateShowtime, cancelShowtime,
};
