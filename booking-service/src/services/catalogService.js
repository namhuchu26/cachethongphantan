// Phim, suất chiếu, sơ đồ ghế (phía khách).
const { pool, readPool } = require('../infra/db');
const { redis, eventSub } = require('../infra/redis');
const config = require('../config');
const { createSeatLock, SOLD } = require('./seatLock');
const { HttpError } = require('../errors');

const seatLock = createSeatLock(redis);

// ---------- Cache thông tin suất chiếu trong RAM mỗi bản Booking ----------
// F4 – VÔ HIỆU HÓA CACHE GIỮA CÁC BẢN: admin đổi giá trên booking-1 thì booking-2, 3 vẫn
// đang cache giá cũ. Sau mỗi lần ghi danh mục, bản xử lý phát "catalog_changed" qua Redis
// Pub/Sub; mọi bản (kể cả chính nó) nghe và xóa cache. TTL 60 giây là lưới an toàn nếu lỡ
// mất tin (Pub/Sub của Redis không đảm bảo giao tin).
const CHANNEL = 'catalog_changed';
const showtimeCache = new Map(); // showtimeId → { at, value }

function clearCache(showtimeId) {
  if (showtimeId) showtimeCache.delete(Number(showtimeId));
  else showtimeCache.clear();
}

async function startCatalogListener() {
  await eventSub.subscribe(CHANNEL);
  eventSub.on('message', (channel, msg) => {
    if (channel !== CHANNEL) return;
    try { clearCache(JSON.parse(msg).showtimeId); } catch { clearCache(); }
  });
}

/** Gọi sau mỗi lần ghi danh mục. Không truyền showtimeId = xóa toàn bộ cache. */
async function publishCatalogChanged(showtimeId = null) {
  clearCache(showtimeId);
  await redis.publish(CHANNEL, JSON.stringify({ showtimeId, by: config.serverName }));
}

async function getShowtime(showtimeId) {
  const hit = showtimeCache.get(showtimeId);
  if (hit && Date.now() - hit.at < config.catalogCacheTtlMs) return hit.value;
  const { rows } = await pool.query(
    `SELECT s.id, s.start_at, s.end_at, s.price, s.vip_surcharge, s.status, s.room_id,
            r.name AS room_name, r.rows, r.cols,
            m.id AS movie_id, m.title, m.genre, m.duration_min, m.poster_version, (m.poster IS NOT NULL) AS has_poster
       FROM showtimes s JOIN rooms r ON r.id = s.room_id JOIN movies m ON m.id = s.movie_id
      WHERE s.id = $1`, [showtimeId]);
  if (rows.length === 0) return null;
  const seats = (await pool.query(
    'SELECT id, row_label, col_no, type FROM seats WHERE room_id = $1 ORDER BY row_label, col_no',
    [rows[0].room_id])).rows;
  const st = { ...rows[0], seats, seatById: new Map(seats.map((s) => [s.id, s])) };
  showtimeCache.set(showtimeId, { at: Date.now(), value: st });
  return st;
}

const seatLabel = (seat) => `${seat.row_label}${seat.col_no}`;
const seatPrice = (st, seat) => st.price + (seat.type === 'vip' ? st.vip_surcharge : 0);

/** S3: còn bán vé cho suất này không (chưa hủy, còn trên 15 phút tới giờ chiếu) */
function assertBookable(st) {
  if (st.status !== 'scheduled') throw new HttpError(409, 'Suất chiếu này đã bị hủy');
  const cutoff = new Date(st.start_at).getTime() - config.bookingCutoffMinutes * 60000;
  if (Date.now() > cutoff) {
    throw new HttpError(409, `Đã ngừng bán vé (chỉ bán tới ${config.bookingCutoffMinutes} phút trước giờ chiếu)`);
  }
}

const isBookable = (st) => {
  try { assertBookable(st); return true; } catch { return false; }
};

const movieDto = (m) => ({
  id: m.id, title: m.title, genre: m.genre, durationMin: m.duration_min, description: m.description,
  posterUrl: m.has_poster ? `/api/movies/${m.id}/poster?v=${m.poster_version}` : null,
});

async function listMovies() {
  const { rows } = await readPool.query(            // giai đoạn 4: đọc bản phụ tại chỗ (chấp nhận trễ vài trăm ms)
    `SELECT id, title, genre, duration_min, description, poster_version, (poster IS NOT NULL) AS has_poster
       FROM movies WHERE NOT hidden ORDER BY id`);
  return rows.map(movieDto);
}

/** Suất chiếu còn bán vé của một phim */
async function listShowtimes(movieId) {
  const { rows } = await readPool.query(
    `SELECT s.id, s.start_at, s.price, s.vip_surcharge, r.name AS room_name
       FROM showtimes s JOIN rooms r ON r.id = s.room_id JOIN movies m ON m.id = s.movie_id
      WHERE s.movie_id = $1 AND s.status = 'scheduled' AND NOT m.hidden
        AND s.start_at > now() + make_interval(mins => $2)
      ORDER BY s.start_at`, [movieId, config.bookingCutoffMinutes]);
  return rows;
}

async function getPoster(movieId) {
  const { rows } = await readPool.query('SELECT poster, poster_mime, poster_version FROM movies WHERE id = $1', [movieId]);
  if (!rows[0] || !rows[0].poster) throw new HttpError(404, 'Phim chưa có poster');
  return rows[0];
}

/**
 * Sơ đồ ghế: gộp trạng thái thật từ PostgreSQL (đã bán) và Redis (đang giữ).
 * S6: khách chỉ thấy "đang giữ" hoặc "của bạn", không thấy ai giữ. Admin thấy mã người giữ.
 */
async function seatMap(showtimeId, user = null) {
  const st = await getShowtime(showtimeId);
  if (!st) throw new HttpError(404, 'Không tìm thấy suất chiếu');
  const sold = new Set((await pool.query(
    `SELECT seat_id FROM tickets WHERE showtime_id = $1 AND status = 'VALID'`, [showtimeId])).rows.map((r) => r.seat_id));
  const states = await seatLock.states(showtimeId, st.seats.map((s) => s.id));
  const isAdmin = user?.role === 'admin';
  return {
    showtime: {
      id: st.id, startAt: st.start_at, endAt: st.end_at, price: st.price, vipPrice: st.price + st.vip_surcharge,
      room: st.room_name, rows: st.rows, cols: st.cols, status: st.status, bookable: isBookable(st),
      movie: {
        id: st.movie_id, title: st.title, genre: st.genre, durationMin: st.duration_min,
        posterUrl: st.has_poster ? `/api/movies/${st.movie_id}/poster?v=${st.poster_version}` : null,
      },
    },
    seats: st.seats.map((s) => {
      const v = states.get(s.id);
      let status = 'free';
      let holder;
      if (s.type === 'broken') status = 'broken';
      else if (sold.has(s.id) || v === SOLD) status = 'sold';
      else if (v) {
        const uid = v.split(':')[0];
        status = user && uid === user.id ? 'mine' : 'held';
        if (isAdmin) holder = uid;
      }
      return {
        id: s.id, label: seatLabel(s), row: s.row_label, col: s.col_no,
        rowIndex: s.row_label.charCodeAt(0) - 65, type: s.type, status, holder,
      };
    }),
  };
}

module.exports = {
  getShowtime, listMovies, listShowtimes, getPoster, seatMap, seatLabel, seatPrice, seatLock,
  assertBookable, startCatalogListener, publishCatalogChanged, movieDto,
};
