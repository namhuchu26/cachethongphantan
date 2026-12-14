// Socket.IO + Redis adapter.
// Mỗi người xem có thể kết nối vào một bản Booking khác nhau. Redis adapter chuyển sự kiện
// giữa các bản, nên emit ở booking-1 thì client đang nối với booking-2, 3 cũng nhận được.
const { Server } = require('socket.io');
const { createAdapter } = require('@socket.io/redis-adapter');
const config = require('../config');
const { pubClient, subClient } = require('../infra/redis');
const { verifyAccessToken } = require('../middleware/auth');

let io = null;

function initRealtime(httpServer) {
  io = new Server(httpServer, { cors: { origin: '*' } });
  io.adapter(createAdapter(pubClient, subClient));

  io.on('connection', async (socket) => {
    const token = socket.handshake.auth && socket.handshake.auth.token;
    if (token) {
      try {
        const user = await verifyAccessToken(token);
        socket.data.userId = user.id;
        socket.join(`user:${user.id}`); // để gửi kết quả đặt vé / hoàn tiền riêng cho người đó
      } catch { /* khách chưa đăng nhập vẫn xem được sơ đồ ghế */ }
    }
    socket.emit('hello', { server: config.serverName });

    socket.on('join_showtime', (showtimeId) => socket.join(`showtime:${Number(showtimeId)}`));
    socket.on('leave_showtime', (showtimeId) => socket.leave(`showtime:${Number(showtimeId)}`));
  });
  return io;
}

function toShowtime(showtimeId, event, payload) {
  if (io) io.to(`showtime:${showtimeId}`).emit(event, { ...payload, showtimeId, by: config.serverName });
}

function toUser(userId, event, payload) {
  if (io) io.to(`user:${userId}`).emit(event, payload);
}

/** S4: ngắt mọi WebSocket của bản này để trình duyệt tự nối lại sang bản Booking khác.
 *  Không dùng io.close() vì nó gọi http.Server#close (cắt cả kết nối HTTP đang nhận request). */
function closeRealtime() {
  if (!io) return;
  io.local.disconnectSockets(true);
  io.engine.close();
}

module.exports = { initRealtime, toShowtime, toUser, closeRealtime };
