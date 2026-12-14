# CinemaDS – Hệ thống đặt vé xem phim phân tán chống đặt trùng ghế

Đồ án môn **Các hệ thống phân tán**. Nhiều Booking Server chạy song song sau Nginx; mỗi ghế của một
suất chiếu chỉ bán được đúng một lần nhờ **khóa phân tán trên Redis** (lớp 1) và **ràng buộc UNIQUE
trong PostgreSQL** (lớp 2). Thanh toán và hoàn tiền xử lý bất đồng bộ qua **RabbitMQ**, gọi một
**cổng thanh toán giả lập** có idempotency key.

Sơ đồ kiến trúc, luồng đặt vé và vòng đời ghế: `../docs/so-do-du-an.drawio` (mở bằng https://app.diagrams.net
hoặc extension "Draw.io Integration" của VS Code). Kế hoạch hoàn thiện: xem `../docs/agent.md`.

## Chạy hệ thống

Yêu cầu: Docker Desktop đang chạy, Node.js 18+ (để chạy test và kiểm thử tải trên máy).

```bash
cd cinema-booking
docker compose up -d --build --wait      # lần đầu mất vài phút; 10 container phải "healthy"/"running"
```

Đổi `db/schema.sql` hoặc `db/seed.sql` thì phải tạo lại dữ liệu: `docker compose down -v && docker compose up -d --build --wait`.

| Địa chỉ | Nội dung |
| --- | --- |
| http://localhost:8080 | Trang khách: phim → suất chiếu → chọn ghế → thanh toán → Vé của tôi (QR) |
| http://localhost:8080/checkin.html | Soát vé bằng camera hoặc nhập mã (nhân viên) |
| http://localhost:8080/admin.html | Quản trị: suất chiếu, phim, phòng + sơ đồ ghế, đơn hàng, người dùng, báo cáo, nhật ký, cổng thanh toán |
| http://localhost:8080/dashboard.html | Vận hành: server sống/chết, bật/tắt khóa, hàng đợi, sơ đồ ghế realtime |
| http://localhost:15673 | Trang quản trị RabbitMQ (cinema / cinema) |

### Tài khoản demo

| Vai | Email | Mật khẩu |
| --- | --- | --- |
| Quản trị | `admin@cinema.local` | `admin123` |
| Nhân viên soát vé | `staff@cinema.local` | `staff123` |
| Khách | `an@cinema.local`, `binh@cinema.local` | `123456` |

Khách mới tự đăng ký ở trang Đăng nhập. Tài khoản được Booking Server tạo khi khởi động lần đầu (đổi bằng biến
`ADMIN_EMAIL`, `ADMIN_PASSWORD`; tắt tài khoản demo bằng `SEED_DEMO_USERS=0`).

Dữ liệu mẫu có **suất 7 bắt đầu 90 phút sau khi tạo database** để thử ngay mua vé → soát vé (soát vé mở từ 2 giờ
trước giờ chiếu; ngừng bán 15 phút trước giờ chiếu; khách hủy vé được trước giờ chiếu 2 giờ). Xem lại sau đó thì
vào Quản trị → Suất chiếu → thêm suất mới.

## Các thành phần (10 container)

| Container | Vai trò |
| --- | --- |
| `cds-nginx` | Load balancer, chia request round-robin cho 3 Booking Server, tự bỏ qua server chết; phục vụ frontend |
| `booking-1`, `booking-2`, `booking-3` | Booking Server (Node.js + Express + Socket.IO), stateless, cùng một code; health check kiểm tra Redis + PostgreSQL + RabbitMQ; tắt êm khi nhận SIGTERM |
| `cds-redis` | Khóa ghế (TTL) + lượt giữ, refresh token, mốc thu hồi phiên, cấu hình dùng chung, nhịp tim, Pub/Sub (Socket.IO, vô hiệu hóa cache) |
| `cds-postgres` | Người dùng, phim, phòng, ghế, suất chiếu (chống trùng lịch bằng EXCLUDE), đơn, vé (`UNIQUE (showtime_id, seat_id) WHERE VALID`), hoàn tiền, nhật ký |
| `cds-rabbitmq` | Hàng đợi `payments` và `refunds` (durable), mỗi hàng đợi có dead-letter queue |
| `payment-gateway` | Cổng thanh toán giả lập (vai ngân hàng bên ngoài): trừ tiền / hoàn tiền có idempotency key, chọn được chế độ lỗi để demo |
| `payment-worker` | Thanh toán đơn mới, hoàn tiền khi hủy (Saga), xử lý dead-letter queue |
| `expiry-listener` | Nghe sự kiện hết hạn khóa ghế của Redis, báo trình duyệt đổi ghế về trống |

## Cấu trúc thư mục

```
cinema-booking/
├── docker-compose.yml
├── nginx/nginx.conf                      # upstream 3 server, failover, WebSocket
├── db/schema.sql, db/seed.sql            # bảng + dữ liệu mẫu (3 phim, 2 phòng, 7 suất)
├── booking-service/
│   ├── src/index.js                      # khởi động, /health, tắt êm (S4)
│   ├── src/middleware/auth.js            # JWT + thu hồi phiên tức thì qua Redis (F1)
│   ├── src/services/seatLock.js          # ★ KHÓA GHẾ PHÂN TÁN (Lua): giữ, thêm, nhả, đóng băng lượt giữ
│   ├── src/services/holdService.js       # giữ / gộp / nhả ghế (một lượt giữ = một giỏ hàng)
│   ├── src/services/bookingService.js    # thanh toán, Vé của tôi, hủy vé (Saga bước 1)
│   ├── src/services/ticketService.js     # QR có chữ ký HMAC, soát vé compare-and-set (F3)
│   ├── src/services/catalogService.js    # phim, suất, sơ đồ ghế + vô hiệu hóa cache qua Pub/Sub (F4)
│   ├── src/services/adminCatalogService.js  # quản trị phim, phòng + sơ đồ ghế, suất chiếu
│   ├── src/services/authService.js, userAdminService.js, adminBookingService.js, reportService.js, audit.js
│   ├── src/routes/index.js               # toàn bộ REST API
│   └── tests/seatLock.test.js            # 12 unit test khóa ghế / lượt giữ (Redis thật)
├── payment-worker/src/worker.js          # ★ ACK thủ công, retry, DLQ, idempotent, hoàn tiền bù trừ
├── payment-gateway/src/server.js         # cổng thanh toán giả lập (F7)
├── expiry-listener/src/listener.js       # nghe __keyevent@0__:expired
├── frontend/                             # index, login, seats, my-tickets, ticket, account, checkin, admin, dashboard
├── tests/integration.test.mjs            # 14 test tích hợp trên cả hệ thống
└── loadtest/rush.js                      # kiểm thử tải 5.000 request vào 100 ghế
```

## Kiểm thử

Cần hệ thống đang chạy (`docker compose up -d --build --wait`).

```bash
cd booking-service && npm ci && cd ..      # lần đầu: cài thư viện cho unit test
npm run test:all                           # 12 unit test + 14 test tích hợp
node loadtest/rush.js                      # D2: 5.000 request vào 100 ghế (lần đầu tự tạo 300 tài khoản khách)
```

GitHub Actions (`.github/workflows/test.yml`) chạy toàn bộ những lệnh trên mỗi lần push.

## Kịch bản demo

| # | Kịch bản | Cách làm |
| --- | --- | --- |
| D1 | Hai người cùng bấm một ghế | 2 trình duyệt (1 thường + 1 ẩn danh), đăng nhập `an` và `binh`, vào cùng suất. Bấm ghế là giữ ngay; bên kia thấy ghế chuyển vàng tức thì, bấm vào thì báo "đã có người chọn". |
| D2 | Bắn tải, bật/tắt khóa | `node loadtest/rush.js` khi khóa BẬT → 100 lượt giữ, 0 trùng. Tắt khóa ở trang Vận hành, chạy lại → hàng chục ghế bị giữ trùng. **Nhớ bật lại khóa.** |
| D3 | Giữ ghế hết hạn | Vận hành: thời gian giữ ghế 20 giây. Giữ ghế rồi không thanh toán → ghế tự về trống trên mọi màn hình. |
| D4 | Booking Server chết | `docker stop booking-2` (tắt êm: phục vụ nốt request đang chạy) → trang Vận hành báo CHẾT, đặt vé vẫn chạy. `docker start booking-2`. |
| D5 | Worker chết | `docker stop payment-worker`, thanh toán → đơn nằm chờ (hàng đợi = 1). `docker start payment-worker` → PAID. |
| D6 | Gửi trùng thanh toán | Trang chọn ghế: giữ ghế rồi bấm "Thử gửi trùng thanh toán 2 lần" → 2 request cùng Idempotency-Key chỉ tạo 1 đơn. |
| D12 | Hai cửa soát cùng quét một vé | Mở `checkin.html` ở 2 tab (đăng nhập `staff`), dán cùng một mã QR, bấm gần như cùng lúc → đúng một tab "MỜI VÀO", tab kia "VÉ ĐÃ DÙNG". |
| D13 | Đổi giá có hiệu lực trên mọi bản | Quản trị → Suất chiếu → Sửa giá → tải lại trang chọn ghế nhiều lần (badge "API: booking-x" đổi) → luôn là giá mới. |
| D14 | Cổng thanh toán treo | Quản trị → Cổng thanh toán → "Treo" → mua vé → `docker compose logs -f payment-worker`: quá thời gian chờ → hỏi lại cổng → PAID, cổng chỉ có 1 lệnh trừ tiền. |
| D15 | Hủy vé, người khác mua lại | Khách hủy vé ở Vé của tôi (suất còn > 2 giờ) → hoàn tiền → ghế trống lại trên mọi màn hình → khách khác mua được. |

## Lệnh hữu ích

```bash
docker compose logs -f payment-worker expiry-listener   # worker xử lý đơn / hoàn tiền, ghế hết hạn
docker compose logs -f booking-1 booking-2 booking-3
docker exec -it cds-redis redis-cli keys 'seat:*'        # xem khóa ghế trên Redis
docker exec -it cds-postgres psql -U cinema -c "select status, count(*) from bookings group by status"
```

## REST API (tóm tắt)

| Nhóm | API |
| --- | --- |
| Tài khoản | `POST /api/auth/register`, `/login`, `/refresh`, `/logout` · `GET/PUT /api/me` · `PUT /api/me/password` |
| Khách | `GET /api/movies`, `/movies/:id/showtimes`, `/movies/:id/poster`, `/showtimes/:id/seats` · `POST /api/showtimes/:id/holds` · `DELETE /api/holds/:token[/seats/:seatId]` · `POST /api/bookings` (header `Idempotency-Key`) · `GET /api/bookings/:id` |
| Vé của tôi | `GET /api/me/bookings?scope=upcoming\|past\|cancelled`, `GET /api/me/bookings/:id` (kèm QR), `POST /api/me/bookings/:id/cancel` |
| Nhân viên | `POST /api/checkin {code}` |
| Quản trị | `/api/admin/movies`, `/rooms`, `/showtimes` (+ `/cancel`), `/bookings` (+ `/cancel`, `/retry-refund`), `/users` (+ `/reset-password`), `/reports` (+ `/export.csv`), `/audit`, `/gateway`, `/stats`, `/lock`, `/hold-ttl`, `/reset` |

Sự kiện Socket.IO (server → client): `hello`, `seats_held`, `seats_released`, `seats_sold`, `seats_reset`,
`showtime_cancelled`, `booking_result`. Client → server: `join_showtime`, `leave_showtime`.
