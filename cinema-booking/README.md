# CinemaDS – Hệ thống đặt vé xem phim phân tán chống đặt trùng ghế

Đồ án môn **Các hệ thống phân tán**. Nhiều Booking Server chạy song song sau Nginx; mỗi ghế của một
suất chiếu chỉ bán được đúng một lần nhờ **khóa phân tán trên Redis** (lớp 1) và **ràng buộc UNIQUE
trong PostgreSQL** (lớp 2). Thanh toán và hoàn tiền xử lý bất đồng bộ qua **RabbitMQ**, gọi một
**cổng thanh toán giả lập** có idempotency key.

Giai đoạn 2 (chịu lỗi trong code): **Transactional Outbox** (đơn đã ghi thì chắc chắn tới Worker),
**rate limit phân tán** trên Redis, **ghim khóa + fencing token** (người đang giữ khóa hợp lệ luôn thắng),
**2 Payment Worker + 2 Expiry Listener bầu leader bằng lease**, và **một đồng hồ chung** (giờ của Redis).

Giai đoạn 3 (hạ tầng chịu lỗi): **Redis 1 master + 2 replica với 3 Sentinel** tự bầu master mới khi master chết,
và **cụm RabbitMQ 3 nút với quorum queue** (Raft) – chết 1 nút không mất tin, không ngừng nhận thanh toán.

Sơ đồ kiến trúc, luồng đặt vé và vòng đời ghế: `../docs/so-do-du-an.drawio` (mở bằng https://app.diagrams.net
hoặc extension "Draw.io Integration" của VS Code). Kế hoạch hoàn thiện: xem `../docs/agent.md`.

## Chạy hệ thống

Yêu cầu: Docker Desktop đang chạy, Node.js 18+ (để chạy test và kiểm thử tải trên máy).

```bash
cd cinema-booking
cp .env.example .env                     # lần đầu: mật khẩu, secret – rồi ĐỔI giá trị trong .env
docker compose up -d --build --wait      # lần đầu mất vài phút; 19 container phải "healthy"/"running"
```

Mật khẩu PostgreSQL, RabbitMQ, Redis, Erlang cookie, `JWT_SECRET`, `QR_SECRET`, mật khẩu admin nằm trong `.env` (không commit).
Máy đã có `.env` từ giai đoạn 2 thì thêm 2 dòng `REDIS_PASSWORD=…` và `RABBITMQ_ERLANG_COOKIE=…` (xem `.env.example`).
Thiếu `.env` thì `docker compose` dừng ngay và báo lỗi.

Đổi `db/schema.sql` hoặc `db/seed.sql` thì phải tạo lại dữ liệu: `docker compose down -v && docker compose up -d --build --wait`.
Muốn giữ dữ liệu cũ của giai đoạn 1 thì chạy `db/migrations/002-giai-doan-2.sql` (hướng dẫn trong file).

| Địa chỉ | Nội dung |
| --- | --- |
| http://localhost:8080 | Trang khách: phim → suất chiếu → chọn ghế → thanh toán → Vé của tôi (QR) |
| http://localhost:8080/checkin.html | Soát vé bằng camera hoặc nhập mã (nhân viên) |
| http://localhost:8080/admin.html | Quản trị: suất chiếu, phim, phòng + sơ đồ ghế, đơn hàng, người dùng, báo cáo, nhật ký, cổng thanh toán |
| http://localhost:8080/dashboard.html | Vận hành: server sống/chết, bật/tắt khóa, hàng đợi, sơ đồ ghế realtime |
| http://localhost:15673, 15674, 15675 | Trang quản trị RabbitMQ của nút 1, 2, 3 (tài khoản `RABBITMQ_USER` / `RABBITMQ_PASSWORD` trong `.env`) |

### Tài khoản demo

| Vai | Email | Mật khẩu |
| --- | --- | --- |
| Quản trị | `admin@cinema.local` | `admin123` |
| Nhân viên soát vé | `staff@cinema.local` | `staff123` |
| Khách | `an@cinema.local`, `binh@cinema.local` | `123456` |

Khách mới tự đăng ký ở trang Đăng nhập. Tài khoản được Booking Server tạo khi khởi động lần đầu (đổi bằng biến
`ADMIN_EMAIL`, `ADMIN_PASSWORD` trong `.env`; tắt tài khoản demo bằng `SEED_DEMO_USERS=0`).

Dữ liệu mẫu có **suất 7 bắt đầu 90 phút sau khi tạo database** để thử ngay mua vé → soát vé (soát vé mở từ 2 giờ
trước giờ chiếu; ngừng bán 15 phút trước giờ chiếu; khách hủy vé được trước giờ chiếu 2 giờ). Xem lại sau đó thì
vào Quản trị → Suất chiếu → thêm suất mới. (`loadtest/rush.js` tự tạo suất riêng "Kiểm thử tải", không cần suất mẫu.)

## Các thành phần (19 container)

| Container | Vai trò |
| --- | --- |
| `cds-nginx` | Load balancer, chia request round-robin cho 3 Booking Server, tự bỏ qua server chết; phục vụ frontend |
| `booking-1`, `booking-2`, `booking-3` | Booking Server (Node.js + Express + Socket.IO), stateless, cùng một code; health check kiểm tra Redis + PostgreSQL + RabbitMQ; tắt êm khi nhận SIGTERM; mỗi bản chạy vòng **relay outbox** và job dọn đơn PENDING quá 10 phút |
| `cds-redis-1`, `-2`, `-3` | Redis: 1 master + 2 replica (ghi đĩa AOF). Khóa ghế (TTL) + lượt giữ, **fencing token**, refresh token, mốc thu hồi phiên, cấu hình dùng chung, **bộ đếm rate limit**, **lease bầu leader**, nhịp tim, Pub/Sub (Socket.IO, vô hiệu hóa cache); lệnh `TIME` là **đồng hồ chung**. Master bị cô lập khỏi mọi replica thì từ chối ghi (`min-replicas-to-write 1`) |
| `cds-sentinel-1`, `-2`, `-3` | Redis Sentinel: theo dõi master, 2/3 đồng ý master chết thì bầu replica lên thay; client hỏi sentinel "master hiện tại là ai" |
| `cds-postgres` | Người dùng, phim, phòng, ghế, suất chiếu (chống trùng lịch bằng EXCLUDE), đơn, vé (`UNIQUE (showtime_id, seat_id) WHERE VALID`), **`seat_fence`** (fencing token lớn nhất mỗi ghế), **`outbox`**, hoàn tiền, nhật ký |
| `cds-rabbitmq-1`, `-2`, `-3` | Cụm RabbitMQ 3 nút. Hàng đợi `payments`, `refunds` + dead-letter queue đều là **quorum queue** (3 bản sao, Raft): tin được ghi lên đa số nút rồi mới xác nhận |
| `payment-gateway` | Cổng thanh toán giả lập (vai ngân hàng bên ngoài): trừ tiền / hoàn tiền có idempotency key, chọn được chế độ lỗi để demo |
| `payment-worker-1`, `payment-worker-2` | Thanh toán đơn mới (**ghim khóa → trừ tiền → ghi vé có kiểm tra fencing token**), hoàn tiền khi hủy (Saga), xử lý dead-letter queue. RabbitMQ chia job cho 2 bản; bản chết thì job chưa ACK được giao lại |
| `expiry-listener-1`, `expiry-listener-2` | Nghe sự kiện hết hạn khóa ghế của Redis, báo trình duyệt đổi ghế về trống. **Bầu leader bằng lease** (chỉ leader phát), leader **quét đối chiếu** 30 giây/lần để bù tin bị lỡ |

## Cấu trúc thư mục

```
cinema-booking/
├── docker-compose.yml
├── nginx/nginx.conf                      # upstream 3 server, failover, WebSocket
├── .env.example                          # mẫu mật khẩu / secret → cp sang .env
├── db/schema.sql, db/seed.sql            # bảng + dữ liệu mẫu (3 phim, 2 phòng, 7 suất)
├── db/migrations/002-giai-doan-2.sql     # chuyển database cũ sang giai đoạn 2, không mất dữ liệu
├── redis/start-redis.sh, start-sentinel.sh  # khởi động nút Redis / Sentinel (vai trò nhớ trong volume)
├── rabbitmq/cluster.conf                 # 3 nút tự ghép cụm, pause_minority, tự bổ sung bản sao quorum
├── booking-service/
│   ├── src/index.js                      # khởi động, /health, tắt êm (S4)
│   ├── src/middleware/auth.js            # JWT + thu hồi phiên tức thì qua Redis (F1)
│   ├── src/middleware/rateLimit.js       # ★ rate limit phân tán: bộ đếm chung trên Redis (hạng mục 2)
│   ├── src/services/seatLock.js          # ★ KHÓA GHẾ PHÂN TÁN (Lua): giữ, thêm, nhả, đóng băng, ghim, fencing token
│   ├── src/services/holdService.js       # giữ / gộp / nhả ghế (một lượt giữ mỗi người mỗi suất, giờ Redis)
│   ├── src/services/bookingService.js    # thanh toán (đơn + outbox cùng transaction), Vé của tôi, hủy vé
│   ├── src/services/outbox.js            # ★ TRANSACTIONAL OUTBOX: relay SKIP LOCKED + dọn đơn treo (hạng mục 1)
│   ├── src/services/ticketService.js     # QR có chữ ký HMAC, soát vé compare-and-set (F3)
│   ├── src/services/catalogService.js    # phim, suất, sơ đồ ghế + vô hiệu hóa cache qua Pub/Sub (F4)
│   ├── src/services/adminCatalogService.js  # quản trị phim, phòng + sơ đồ ghế, suất chiếu
│   ├── src/services/authService.js, userAdminService.js, adminBookingService.js, reportService.js, audit.js
│   ├── src/routes/index.js               # toàn bộ REST API
│   ├── src/infra/redisOptions.js         # ★ nối Redis qua Sentinel (tự sang master mới sau failover)
│   ├── src/infra/mq.js                   # ★ nối cụm RabbitMQ, tự nối lại sang nút khác, khai báo quorum queue
│   ├── src/services/infraStatus.js       # trạng thái Redis master / cụm RabbitMQ cho trang Vận hành
│   └── tests/seatLock.test.js            # 16 unit test khóa ghế / lượt giữ / fencing / ghim (Redis thật)
├── payment-worker/src/worker.js          # ★ ghim khóa, fencing, ACK thủ công, retry, DLQ, idempotent, hoàn tiền bù trừ
├── payment-gateway/src/server.js         # cổng thanh toán giả lập (F7)
├── expiry-listener/src/listener.js       # ★ nghe __keyevent@0__:expired, bầu leader bằng lease, quét đối chiếu
├── frontend/                             # index, login, seats, my-tickets, ticket, account, checkin, admin, dashboard
├── tests/integration.test.mjs            # 14 test tích hợp trên cả hệ thống
├── tests/giai-doan-2.test.mjs            # 7 test tích hợp giai đoạn 2 (outbox có làm sập thật, rate limit…)
├── scenarios/                            # kịch bản chịu lỗi cần tắt/bật container: D7, D8, D16, D17, D18
└── loadtest/rush.js                      # kiểm thử tải 5.000 request vào 100 ghế
```

## Kiểm thử

Cần hệ thống đang chạy (`docker compose up -d --build --wait`).

```bash
npm run test:all                           # 16 unit test (chạy TRONG booking-1, nối Redis qua Sentinel) + 21 test tích hợp
node loadtest/rush.js                      # D2: 5.000 request vào 100 ghế (lần đầu tự tạo 300 tài khoản khách)
npm run scenarios                          # D7, D8, D16–D18: tắt/bật container thật (mất khoảng 4 phút)
```

GitHub Actions (`.github/workflows/test.yml`) chạy toàn bộ những lệnh trên mỗi lần push.

## Kịch bản demo

| # | Kịch bản | Cách làm |
| --- | --- | --- |
| D1 | Hai người cùng bấm một ghế | 2 trình duyệt (1 thường + 1 ẩn danh), đăng nhập `an` và `binh`, vào cùng suất. Bấm ghế là giữ ngay; bên kia thấy ghế chuyển vàng tức thì, bấm vào thì báo "đã có người chọn". |
| D2 | Bắn tải, bật/tắt khóa | `node loadtest/rush.js` khi khóa BẬT → 100 lượt giữ, 0 trùng. Tắt khóa ở trang Vận hành, chạy lại → hàng chục ghế bị giữ trùng. **Nhớ bật lại khóa.** |
| D3 | Giữ ghế hết hạn | Vận hành: thời gian giữ ghế 20 giây. Giữ ghế rồi không thanh toán → ghế tự về trống trên mọi màn hình. |
| D4 | Booking Server chết | `docker stop booking-2` (tắt êm: phục vụ nốt request đang chạy) → trang Vận hành báo CHẾT, đặt vé vẫn chạy. `docker start booking-2`. |
| D5 | Worker chết | `docker stop payment-worker-1 payment-worker-2`, thanh toán → đơn nằm chờ (hàng đợi = 1). `docker start payment-worker-1 payment-worker-2` → PAID (nếu chưa ai giữ lại ghế trong lúc chờ – xem D16). |
| D6 | Gửi trùng thanh toán | Trang chọn ghế: giữ ghế rồi bấm "Thử gửi trùng thanh toán 2 lần" → 2 request cùng Idempotency-Key chỉ tạo 1 đơn. |
| D7 | Redis master chết | `node scenarios/d07-redis-failover.mjs`. Hoặc tay: Vận hành xem "Redis master: ★ redis-1" → `docker stop cds-redis-1` (thay bằng master hiện tại) → khoảng 4–6 giây sau thẻ đổi sang master mới, đặt vé vẫn chạy (request chỉ chậm vài giây, không lỗi) → `docker start cds-redis-1` → nó quay lại làm replica. Chạy lại để failover qua lại. |
| D8 | Nút RabbitMQ chết | `node scenarios/d08-rabbitmq-node.mjs`. Hoặc tay: tắt 2 worker, đặt 3 vé → `docker stop` nút đang là leader của queue payments (xem Vận hành) → leader mới, 3 tin còn nguyên, đặt thêm vé được. Tắt thêm 1 nút → mất đa số: queue ngừng nhận, nhưng API vẫn nhận đơn (nằm trong outbox) → bật lại các nút → relay gửi, bật worker → mọi đơn PAID. |
| D12 | Hai cửa soát cùng quét một vé | Mở `checkin.html` ở 2 tab (đăng nhập `staff`), dán cùng một mã QR, bấm gần như cùng lúc → đúng một tab "MỜI VÀO", tab kia "VÉ ĐÃ DÙNG". |
| D13 | Đổi giá có hiệu lực trên mọi bản | Quản trị → Suất chiếu → Sửa giá → tải lại trang chọn ghế nhiều lần (badge "API: booking-x" đổi) → luôn là giá mới. |
| D14 | Cổng thanh toán treo | Quản trị → Cổng thanh toán → "Treo" → mua vé → `docker compose logs -f payment-worker`: quá thời gian chờ → hỏi lại cổng → PAID, cổng chỉ có 1 lệnh trừ tiền. |
| D15 | Hủy vé, người khác mua lại | Khách hủy vé ở Vé của tôi (suất còn > 2 giờ) → hoàn tiền → ghế trống lại trên mọi màn hình → khách khác mua được. |
| D16 | Người giữ khóa hợp lệ luôn thắng (fencing) | `node scenarios/d16-fencing.mjs`. Tắt worker, An thanh toán, khóa An hết hạn, Bình giữ ghế, bật worker. Fencing TẮT → An lấy mất ghế, Bình thua. Fencing BẬT → An FAILED (không bị trừ tiền), Bình PAID. Làm tay: Vận hành → thời gian giữ 10 giây, gia hạn khi thanh toán 5 giây, bật/tắt "Ghim khóa + fencing". |
| D17 | Listener leader chết | `node scenarios/d17-listener-leader.mjs`. Hoặc tay: Vận hành xem ★ LEADER → `docker kill expiry-listener-1` (hoặc -2) → sau ≤ 10 giây bản kia thành ★ LEADER. Tắt cả hai, để ghế hết hạn, bật lại → ghế vẫn được báo trống (ô "Ghế báo lại nhờ quét đối chiếu"). |
| D18 | Worker chết giữa lúc trừ tiền | `node scenarios/d18-worker-crash.mjs`. Cổng chậm 6 giây; `docker kill` worker đang xử lý → bản còn lại nhận lại job → PAID, cổng chỉ có 1 lệnh trừ tiền. |
| D19 | Bản Booking sập giữa ghi DB và gửi RabbitMQ (Outbox) | Vận hành → "Làm sập bản Booking sau khi ghi đơn" → đặt vé ở tab khác → trình duyệt báo lỗi, bản đó khởi động lại; ô "Outbox chưa gửi" = 1 rồi về 0 sau ~5 giây (`docker compose logs booking-1 booking-2 booking-3 \| grep relay`) → bấm Thanh toán lại → đơn đã PAID. Cần `ALLOW_CHAOS=1`. |
| D20 | Rate limit phân tán | Script gửi 30 request giữ ghế trong 1 giây từ một tài khoản → khoảng 20 bị 429, dù Nginx chia cho cả 3 bản (bộ đếm nằm trên Redis). Ô "Bị giới hạn tốc độ" trên trang Vận hành tăng. Test: `tests/giai-doan-2.test.mjs`. |

## Lệnh hữu ích

```bash
docker compose logs -f payment-worker-1 payment-worker-2 expiry-listener-1 expiry-listener-2   # worker, listener (ai là leader)
docker compose logs -f booking-1 booking-2 booking-3
docker exec cds-sentinel-1 redis-cli -p 26379 sentinel get-master-addr-by-name mymaster   # Redis master hiện tại (IP)
docker exec -it cds-redis-1 redis-cli info replication    # vai trò của nút 1 (thay số 1/2/3)
docker exec -it cds-redis-1 redis-cli --scan --pattern 'seat:*'   # khóa ghế (chạy trên master)
docker exec cds-rabbitmq-1 rabbitmq-queues quorum_status payments # leader / bản sao của queue payments
docker exec -it cds-postgres psql -U cinema -c "select status, count(*) from bookings group by status"
```

## REST API (tóm tắt)

| Nhóm | API |
| --- | --- |
| Tài khoản | `POST /api/auth/register`, `/login`, `/refresh`, `/logout` · `GET/PUT /api/me` · `PUT /api/me/password` |
| Khách | `GET /api/movies`, `/movies/:id/showtimes`, `/movies/:id/poster`, `/showtimes/:id/seats` · `POST /api/showtimes/:id/holds` · `DELETE /api/holds/:token[/seats/:seatId]` · `POST /api/bookings` (header `Idempotency-Key`) · `GET /api/bookings/:id` |
| Vé của tôi | `GET /api/me/bookings?scope=upcoming\|past\|cancelled`, `GET /api/me/bookings/:id` (kèm QR), `POST /api/me/bookings/:id/cancel` |
| Nhân viên | `POST /api/checkin {code}` |
| Quản trị | `/api/admin/movies`, `/rooms`, `/showtimes` (+ `/cancel`), `/bookings` (+ `/cancel`, `/retry-refund`), `/users` (+ `/reset-password`), `/reports` (+ `/export.csv`), `/audit`, `/gateway`, `/stats`, `/lock`, `/hold-ttl`, `/fencing`, `/pay-extend`, `/chaos/crash-after-insert`, `/reset` |

Giới hạn tốc độ (mỗi người dùng, chung cho mọi bản): giữ/nhả ghế 10 request/giây, thanh toán 5 request/giây → vượt nhận **429**.
Giữ ghế trả về `ttlMs` (số mili giây còn lại, tính bằng giờ Redis) – trình duyệt đếm ngược theo số này.

Sự kiện Socket.IO (server → client): `hello`, `seats_held`, `seats_released`, `seats_sold`, `seats_reset`,
`showtime_cancelled`, `booking_result`. Client → server: `join_showtime`, `leave_showtime`.
