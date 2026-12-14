// Toàn bộ REST API.
//   /api/auth/*     đăng ký, đăng nhập, refresh, đăng xuất         (F1)
//   /api/...        phim, suất chiếu, sơ đồ ghế, giữ ghế, thanh toán
//   /api/me/*       tài khoản, Vé của tôi, hủy vé                   (F1, F2, F5)
//   /api/checkin    soát vé – nhân viên                           (F3)
//   /api/admin/*    quản trị – admin                              (F4, F6, F7, dashboard)
const express = require('express');
const { HttpError, wrap, check } = require('../errors');
const { requireUser, optionalUser, requireRole } = require('../middleware/auth');
const { rateLimit } = require('../middleware/rateLimit');
const config = require('../config');
const { redis } = require('../infra/redis');
const auth = require('../services/authService');
const catalog = require('../services/catalogService');
const holds = require('../services/holdService');
const bookings = require('../services/bookingService');
const tickets = require('../services/ticketService');
const users = require('../services/userAdminService');
const adminCatalog = require('../services/adminCatalogService');
const adminBookings = require('../services/adminBookingService');
const reports = require('../services/reportService');
const gateway = require('../services/gatewayAdmin');
const admin = require('../services/adminService');
const settings = require('../services/settings');
const { listAudit } = require('../services/audit');

const router = express.Router();
const id = (v, name = 'Mã') => check.int(v, name, { min: 1 });
const page = (q) => Math.max(1, Number(q.page) || 1);

// ---------- F1: tài khoản ----------
router.post('/auth/register', wrap(async (req, res) => res.status(201).json(await auth.register(req.body))));
router.post('/auth/login', wrap(async (req, res) => res.json(await auth.login(req.body, req.get('x-real-ip') || req.ip))));
router.post('/auth/refresh', wrap(async (req, res) => res.json(await auth.refresh(req.body))));
router.post('/auth/logout', wrap(async (req, res) => { await auth.logout(req.body); res.status(204).end(); }));

router.get('/me', requireUser, wrap(async (req, res) => res.json(await auth.me(req.user.id))));
router.put('/me', requireUser, wrap(async (req, res) => res.json(await auth.updateProfile(req.user.id, req.body))));
router.put('/me/password', requireUser, wrap(async (req, res) => res.json(await auth.changePassword(req.user.id, req.body))));

// ---------- Phim, suất chiếu, sơ đồ ghế ----------
router.get('/movies', wrap(async (_req, res) => res.json(await catalog.listMovies())));
router.get('/movies/:id/showtimes', wrap(async (req, res) => res.json(await catalog.listShowtimes(id(req.params.id)))));
router.get('/movies/:id/poster', wrap(async (req, res) => {
  const p = await catalog.getPoster(id(req.params.id));
  const etag = `"poster-${req.params.id}-${p.poster_version}"`;
  res.set({ ETag: etag, 'Cache-Control': 'public, max-age=86400' });
  if (req.get('if-none-match') === etag) return res.status(304).end();
  res.type(p.poster_mime).send(p.poster);
}));
router.get('/showtimes/:id/seats', optionalUser, wrap(async (req, res) =>
  res.json(await catalog.seatMap(id(req.params.id), req.user))));

// ---------- Giữ ghế / nhả ghế ----------
// body: { seatIds: [...], holdToken?: "..." } – có holdToken thì gộp ghế vào lượt giữ đang có
// Hạng mục 2: giới hạn tốc độ đếm chung trên Redis cho mọi bản Booking
const holdLimit = rateLimit('holds', config.rateLimitHoldsPerSec);
router.post('/showtimes/:id/holds', requireUser, holdLimit, wrap(async (req, res) =>
  res.status(201).json(await holds.holdSeats(req.user, id(req.params.id), req.body?.seatIds, req.body?.holdToken))));
router.delete('/holds/:token/seats/:seatId', requireUser, holdLimit, wrap(async (req, res) =>
  res.json(await holds.releaseSeats(req.user, req.params.token, [id(req.params.seatId)]))));
router.delete('/holds/:token', requireUser, holdLimit, wrap(async (req, res) =>
  res.json(await holds.releaseSeats(req.user, req.params.token))));

// ---------- Thanh toán ----------
router.post('/bookings', requireUser, rateLimit('bookings', config.rateLimitBookingsPerSec), wrap(async (req, res) => {
  const { booking, duplicate } = await bookings.createBooking(req.user, req.body?.holdToken, req.get('idempotency-key'), req.id);
  res.status(202).json({ ...booking, duplicate });
}));
router.get('/bookings/:id', requireUser, wrap(async (req, res) => res.json(await bookings.getBooking(req.user, req.params.id))));

// ---------- F2 + F5: Vé của tôi, hủy vé ----------
router.get('/me/bookings', requireUser, wrap(async (req, res) =>
  res.json(await bookings.listMyBookings(req.user, { scope: req.query.scope, page: page(req.query) }))));
router.get('/me/bookings/:id', requireUser, wrap(async (req, res) => res.json(await bookings.getMyBooking(req.user, req.params.id))));
router.post('/me/bookings/:id/cancel', requireUser, wrap(async (req, res) =>
  res.status(202).json(await bookings.cancelMyBooking(req.user, req.params.id))));

// ---------- F3: soát vé ----------
router.post('/checkin', requireUser, requireRole('staff', 'admin'), wrap(async (req, res) =>
  res.json(await tickets.checkin(req.body?.code, req.user))));

// ================= Quản trị (chỉ admin) =================
const adm = express.Router();
adm.use(requireUser, requireRole('admin'));

// Phim
adm.get('/movies', wrap(async (_req, res) => res.json(await adminCatalog.listMovies())));
adm.post('/movies', wrap(async (req, res) => res.status(201).json(await adminCatalog.createMovie(req.user, req.body))));
adm.put('/movies/:id', wrap(async (req, res) => { await adminCatalog.updateMovie(req.user, id(req.params.id), req.body); res.status(204).end(); }));
adm.put('/movies/:id/poster', express.raw({ type: 'image/*', limit: '3mb' }), wrap(async (req, res) => {
  await adminCatalog.uploadPoster(req.user, id(req.params.id), req.body, req.get('content-type'));
  res.status(204).end();
}));
// Phòng chiếu
adm.get('/rooms', wrap(async (_req, res) => res.json(await adminCatalog.listRooms())));
adm.get('/rooms/:id', wrap(async (req, res) => res.json(await adminCatalog.getRoom(id(req.params.id)))));
adm.post('/rooms', wrap(async (req, res) => res.status(201).json(await adminCatalog.createRoom(req.user, req.body))));
adm.put('/rooms/:id', wrap(async (req, res) => { await adminCatalog.updateRoom(req.user, id(req.params.id), req.body); res.status(204).end(); }));
// Suất chiếu
adm.get('/showtimes', wrap(async (req, res) => res.json(await adminCatalog.listShowtimes({
  from: req.query.from ? check.date(req.query.from, 'Từ ngày') : null,
  to: req.query.to ? check.date(req.query.to, 'Đến ngày') : null,
  movieId: req.query.movieId ? id(req.query.movieId) : null,
  roomId: req.query.roomId ? id(req.query.roomId) : null,
  includeCancelled: req.query.includeCancelled === '1',
}))));
adm.post('/showtimes', wrap(async (req, res) => res.status(201).json(await adminCatalog.createShowtime(req.user, req.body))));
adm.put('/showtimes/:id', wrap(async (req, res) => { await adminCatalog.updateShowtime(req.user, id(req.params.id), req.body); res.status(204).end(); }));
adm.post('/showtimes/:id/cancel', wrap(async (req, res) => res.json(await adminCatalog.cancelShowtime(req.user, id(req.params.id)))));
// Đơn hàng
adm.get('/bookings', wrap(async (req, res) => res.json(await adminBookings.searchBookings({
  q: String(req.query.q || '').trim(), status: req.query.status, page: page(req.query),
}))));
adm.get('/bookings/:id', wrap(async (req, res) => res.json(await adminBookings.getBookingDetail(req.params.id))));
adm.post('/bookings/:id/cancel', wrap(async (req, res) => res.status(202).json(await adminBookings.adminCancel(req.user, req.params.id, req.body?.reason))));
adm.post('/bookings/:id/retry-refund', wrap(async (req, res) => { await adminBookings.retryRefund(req.user, req.params.id); res.status(202).json({ ok: true }); }));
// Người dùng
adm.get('/users', wrap(async (req, res) => res.json(await users.listUsers({
  q: String(req.query.q || '').trim(), role: req.query.role || '', page: page(req.query),
}))));
adm.put('/users/:id', wrap(async (req, res) => res.json(await users.updateUser(req.user, req.params.id, req.body))));
adm.post('/users/:id/reset-password', wrap(async (req, res) => { await users.resetPassword(req.user, req.params.id, req.body); res.status(204).end(); }));
// Báo cáo
adm.get('/reports', wrap(async (req, res) => res.json(await reports.report(req.query))));
adm.get('/reports/export.csv', wrap(async (req, res) => {
  const rep = await reports.report(req.query);
  res.set('Content-Disposition', `attachment; filename="doanh-thu-${rep.from}-${rep.to}.csv"`);
  res.type('text/csv; charset=utf-8').send(reports.toCsv(rep));
}));
// Nhật ký thao tác
adm.get('/audit', wrap(async (req, res) => res.json(await listAudit({ page: page(req.query) }))));
// Cổng thanh toán giả lập (F7)
adm.get('/gateway', wrap(async (_req, res) => res.json(await gateway.getControl())));
adm.put('/gateway', wrap(async (req, res) => res.json(await gateway.setControl(req.body))));
adm.get('/gateway/transactions', wrap(async (_req, res) => res.json(await gateway.transactions())));
// Vận hành / demo (dashboard)
adm.get('/stats', wrap(async (_req, res) => res.json(await admin.getStats())));
adm.put('/lock', wrap(async (req, res) => {
  await settings.setLockEnabled(Boolean(req.body?.enabled));
  res.json(await settings.getSettings());
}));
adm.put('/hold-ttl', wrap(async (req, res) => {
  const seconds = Number(req.body?.seconds);
  if (!Number.isInteger(seconds) || seconds < 10 || seconds > 3600) throw new HttpError(400, 'TTL từ 10 đến 3600 giây');
  await settings.setHoldTtl(seconds);
  res.json(await settings.getSettings());
}));
// Hạng mục 3: bật/tắt ghim khóa + fencing token ở Worker (demo D16 trước/sau)
adm.put('/fencing', wrap(async (req, res) => {
  await settings.setFencingEnabled(Boolean(req.body?.enabled));
  res.json(await settings.getSettings());
}));
// Số giây gia hạn khóa khi bắt đầu thanh toán (mặc định 120; hạ xuống để demo D16 nhanh)
adm.put('/pay-extend', wrap(async (req, res) => {
  const seconds = Number(req.body?.seconds);
  if (!Number.isInteger(seconds) || seconds < 5 || seconds > 600) throw new HttpError(400, 'Gia hạn từ 5 đến 600 giây');
  await settings.setPayExtend(seconds);
  res.json(await settings.getSettings());
}));
// Hạng mục 1: demo "bản Booking sập giữa ghi DB và gửi RabbitMQ". Bản nào nhận đơn kế tiếp sẽ
// thoát ngay sau khi commit; relay của bản khác phải gửi job thay. Chỉ khi ALLOW_CHAOS=1.
adm.post('/chaos/crash-after-insert', wrap(async (_req, res) => {
  if (!config.allowChaos) throw new HttpError(403, 'Chưa bật ALLOW_CHAOS=1 trong .env');
  await redis.set('chaos:crash_after_insert', '1', 'EX', 300);
  res.json({ armed: true });
}));
adm.post('/reset', wrap(async (req, res) => res.json(await admin.resetShowtime(id(req.body?.showtimeId || 1)))));
adm.post('/reset-counters', wrap(async (_req, res) => { await admin.resetCounters(); res.json({ ok: true }); }));

router.use('/admin', adm);

router.use((_req, _res, next) => next(new HttpError(404, 'Không tìm thấy API')));

module.exports = router;
