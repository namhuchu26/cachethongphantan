# agent.md – Nhật ký dự án

File này ghi lại mọi thứ đã làm trong dự án, để lần sau mở ra là biết ngay đang ở đâu, đã xong gì, còn gì.
**Quy ước:** mỗi lần làm thêm việc gì, thêm một mục vào phần "Nhật ký" (mới nhất ở trên) và cập nhật phần "Trạng thái".

---

## 1. Thông tin chung

| Mục | Nội dung |
| --- | --- |
| Môn học | Các hệ thống phân tán (giáo trình *Distributed Systems* 4th ed., van Steen & Tanenbaum – file `Distributed_Systems_4.pdf`) |
| Đề tài | Hệ thống đặt vé xem phim phân tán chống đặt trùng ghế |
| Ngôn ngữ | Node.js (đã so sánh với Python, Java; chọn Node.js vì mạnh về realtime/Socket.IO và I/O đồng thời) |
| Thư mục làm việc | `D:\phantan\demo` |
| Tài liệu đề tài (online, sửa được) | https://claude.ai/artifact/E8NSMfEt6rjUqYzb1JnWdK |

## 2. Các file trong `D:\phantan\demo`

| File / thư mục | Nội dung |
| --- | --- |
| `Distributed_Systems_4.pdf` | Giáo trình (có sẵn) |
| `detai.docx` | Mô tả đề tài chi tiết bằng Word (13 mục: tổng quan, khái niệm, mục tiêu, yêu cầu + kết quả đo, kiến trúc, dữ liệu, luồng xử lý, API, công nghệ, demo + kết quả, liên hệ môn học, kế hoạch, rủi ro + câu hỏi bảo vệ, khác biệt thiết kế/cài đặt). Định dạng `.docx` (Word 2007+), không phải `.doc` cũ. **Đã khớp với code** (cập nhật 03/11/2026). |
| `detai.md` | Bản nguồn Markdown của `detai.docx`. Sửa file này rồi chạy `python tools/md2docx.py detai.md detai.docx` để tạo lại Word (đóng Word trước khi chạy). |
| `tools/md2docx.py` | Script chuyển Markdown → Word (cần `pip install python-docx`); hỗ trợ chèn ảnh `![chú thích](docs/x.png)` |
| `docs/so-do-du-an.drawio` | File **draw.io** 3 trang: (1) Lưu đồ đặt vé – flowchart có điều kiện rẽ nhánh, (2) Luồng người dùng qua các màn hình, (3) Kiến trúc. Mở bằng https://app.diagrams.net hoặc extension "Draw.io Integration" trong VS Code. |
| `docs/` | Ảnh sơ đồ: `kien-truc.png` (kiến trúc), `flow-dat-ve.png` (flow 21 bước của một lượt đặt vé), `trang-thai-ghe.png` (vòng đời ghế). Bản gốc sửa được nằm trong tài liệu online. |
| `cinema-booking/` | Mã nguồn dự án – xem `cinema-booking/README.md` để chạy |
| `agent.md` | File này |

## 3. Trạng thái hiện tại

**Cập nhật 14/12/2026 – xong giai đoạn 0–4 (nhánh `hoan-thien-san-pham`); còn giai đoạn 5 (3 máy thật).**
Kế hoạch 6 giai đoạn: https://claude.ai/artifact/SwfhrePg7Uvg1oWQSCVLG1

| Giai đoạn | Nội dung | Trạng thái |
| --- | --- | --- |
| 0 | Sửa nền S1–S10 | ✅ (S8: còn thiếu 3 ảnh `docs/*.png`, phải xuất tay từ draw.io) |
| 1 | Sản phẩm F1–F7: tài khoản 3 vai, Vé của tôi, QR + soát vé, quản trị, hủy vé/Saga, báo cáo, cổng thanh toán giả lập | ✅ |
| 2 | Chịu lỗi trong code: Outbox, rate limit + `.env`, ghim khóa + fencing token, 2 worker + 2 listener bầu leader + đồng hồ chung | ✅ 14/12/2026 |
| 3 | Redis Sentinel (D7) + RabbitMQ 3 nút quorum queue (D8) | ✅ 14/12/2026 |
| 4 | Cụm giả lập 3 máy trên máy này + Patroni/etcd (D10, D11) + giám sát (Prometheus, Grafana, correlation ID, Jaeger) | ✅ 14/12/2026 |
| 5 | Lên 3 máy Windows thật qua Tailscale (D10 thật bằng `tailscale down`) | ⏭ tiếp theo – cần 2 máy Windows còn lại |

Có **hai bản chạy**:
- **Bản một máy** (`docker-compose.yml`, 19 container, dự phòng + CI): nginx, booking-1/2/3, redis-1/2/3, sentinel-1/2/3, postgres (1 bản), rabbitmq-1/2/3, payment-gateway, payment-worker-1/2, expiry-listener-1/2.
- **Bản cụm** (`cluster/`, ~35 container): 3 "máy" may1/2/3, mỗi máy 10 container (namespace "máy", nginx, booking, worker, listener, redis, sentinel, rabbitmq, pg+patroni, etcd) + "ngoài cụm" (cổng thanh toán, Prometheus, Grafana, redis_exporter, Jaeger). Không còn điểm chết đơn lẻ nào trong 3 máy.
Kiểm thử (cả hai bản): 16 unit + 21 tích hợp + kịch bản chịu lỗi (bản một máy 5: D7, D8, D16–D18; bản cụm 7: thêm D10, D11) + tải D2 – tất cả đạt.

Còn lại ngoài kế hoạch kỹ thuật: báo cáo cuối kỳ, slide, tập demo, xuất 3 ảnh sơ đồ.

## 4. Kết quả kiểm thử đã đo (bản cũ 03/11/2026 – số liệu mới nhất nằm ở nhật ký lần 13–15)

| Kịch bản | Kết quả |
| --- | --- |
| Luồng đặt vé cơ bản | Giữ ghế 201 → người khác giữ trùng 409 → thanh toán 202 → Worker ghi vé → PAID, có mã vé; ghế đã bán giữ lại bị 409; nhả ghế của người khác bị 403 |
| D2 – 5.000 request vào 100 ghế, 200 đồng thời, **BẬT khóa** | 201 = 100, 409 = 4.900, **0 ghế trùng**, ~1.050 request/giây, p50/p95 ≈ 170/370 ms, chia tải đều 1.667 request/server |
| D2 – như trên, **TẮT khóa** | 201 = 170 trên 100 ghế, **51 ghế bị giữ trùng** → chứng minh race condition |
| D4 – `docker stop booking-2` | 12/12 request vẫn 200; dashboard báo booking-2 CHẾT; bật lại thì SỐNG |
| D5 – tắt worker rồi thanh toán | Đơn PENDING, hàng đợi pending = 1, consumers = 0; bật worker → PAID, hàng đợi về 0 |
| D3 – TTL 10 giây | Ghế held → sau 12 giây free; expiry-listener log "[expired] suất 3: ghế 60" |
| D6 – idempotency | 2 request cùng `Idempotency-Key` → cùng 1 booking id (`duplicate: true` ở lần 2) |
| Realtime | 4 client nối vào booking-1/2/3 đều nhận `seats_held` (từ booking-1) và `seats_sold` (từ payment-worker) |
| Unit test | 8/8 pass (`docker compose exec booking-1 npm test`) |

## 5. Quyết định thiết kế & khác biệt so với thiết kế ban đầu

Các điểm dưới đây khác thiết kế ban đầu. **Tài liệu đề tài đã được sửa cho khớp** (mục 13 của `detai.docx` liệt kê lại dạng bảng).

0. **Bấm ghế là giữ ngay (không còn nút "Giữ ghế").** Mỗi người có một lượt giữ (`holdToken`) cho mỗi suất chiếu, giống giỏ hàng: bấm thêm ghế → `POST /holds` kèm `holdToken` → ghế mới khóa cùng giá trị, TTL = thời gian còn lại, nên cả lượt hết hạn cùng lúc. Bấm lại ghế của mình → `DELETE /holds/:token/seats/:seatId`. Trình duyệt xếp hàng các lần bấm (không gửi song song) để mọi ghế vào đúng một lượt giữ. Khi đã thanh toán, hash `hold:{token}` có `paying=1` → không thêm/bớt ghế được.
1. **Đơn hàng được tạo ở Booking Server (PENDING), không phải ở Worker.** Lý do: client cần `bookingId` ngay để theo dõi. Worker chỉ chuyển PENDING → PAID/FAILED và ghi vé. Idempotency nằm ở 2 chỗ: API (`idempotency_key` UNIQUE) và Worker (bỏ qua đơn không còn PENDING, `SELECT … FOR UPDATE`).
2. **Ghế đã bán lưu trên Redis là `SOLD` (không TTL)**, đồng thời API giữ ghế luôn kiểm tra bảng `tickets` trong PostgreSQL trước → Redis mất dữ liệu cũng không bán trùng.
3. **Nginx dùng round-robin cho cả WebSocket, không dùng `ip_hash`.** Client Socket.IO chỉ dùng transport `websocket` nên không cần sticky session; nhờ vậy 2 trình duyệt trên cùng máy vẫn vào 2 server khác nhau (demo D1 đẹp hơn).
4. **Kiểm thử tải dùng script Node (`loadtest/rush.js`) thay vì k6** – không phải cài thêm gì.
5. **Không dùng thư viện `zod`**, kiểm tra dữ liệu vào viết tay. **Chưa làm mã QR** (chỉ có mã đặt vé dạng chữ).
6. Thời gian giữ ghế và bật/tắt khóa lưu trên Redis (`config:hold_ttl`, `config:lock_enabled`) → đổi lúc chạy từ dashboard, áp dụng cho mọi server.
7. Dashboard biết server sống/chết nhờ **nhịp tim**: mỗi server ghi `server:{tên}` lên Redis 2 giây/lần, TTL 6 giây.
8. Cổng trên máy host được đổi để không đụng `D:\phantan\docker-compose.yml` cũ (RabbitMQ 5672/15672, Kafka): web 8080, RabbitMQ UI 15673, Postgres 5433, Redis 6380.

## 6. Lỗi đã gặp và cách sửa

| Lỗi | Nguyên nhân | Cách sửa |
| --- | --- | --- |
| Booking Server khởi động lại vài lần lúc đầu (`ECONNREFUSED :5672`) | RabbitMQ báo healthy trước khi cổng AMQP mở | Thêm vòng thử kết nối lại (tối đa 30 lần × 2 giây) trong `booking-service/src/infra/mq.js` |
| Kiểm thử tải: hàng nghìn lỗi 502 "no live upstreams" | Vài kết nối bị reset dưới tải; Nginx `max_fails=1` nên đánh dấu cả 3 server chết | Nginx: `keepalive 64` + HTTP/1.1 tới upstream, `max_fails=3`; Node: `keepAliveTimeout = 65s` (lớn hơn của Nginx) |
| Tưởng khóa lỗi (18 ghế trùng khi "bật khóa") | Lệnh bật lại khóa ở lần chạy trước bị 502 nên khóa vẫn TẮT | Không phải lỗi code; script in rõ trạng thái khóa ở dòng đầu – luôn kiểm tra dòng đó |
| Người dùng báo: không chọn được nhiều ghế; khách khác không thấy ghế đang chọn | Thiết kế cũ: chọn ghế chỉ lưu ở trình duyệt, phải bấm "Giữ ghế" mới gửi lên server; đã giữ thì khóa không cho chọn thêm | Đổi sang "bấm là giữ" + gộp nhiều ghế vào một lượt giữ (xem mục 5, điểm 0) |
| Khóa phân tán bị TẮT khi kiểm thử lại | Bật/tắt trên dashboard được lưu trên Redis, giữ nguyên cho tới khi đổi lại | Trước khi demo/kiểm thử luôn xem trạng thái khóa trên dashboard |

## 7. Cách tiếp tục lần sau

1. Mở Docker Desktop, `cd D:\phantan\demo\cinema-booking`.
2. Bản một máy: `docker compose up -d --wait` → http://localhost:8080. Bản cụm: `docker compose stop` rồi `node cluster/cum.mjs up` → http://localhost:8081.
3. Kịch bản demo: `cinema-booking/README.md`.

### Việc còn lại

- [x] Push nhánh `hoan-thien-san-pham` lên GitHub – CI xanh (CI chỉ kiểm bản một máy)
- [ ] Xuất 3 ảnh `docs/*.png` và vẽ lại sơ đồ kiến trúc theo bản cụm
- [ ] Cập nhật tài liệu đề tài (`detai.md` / `detai.docx`) và kế hoạch trên Claude Docs cho khớp thực tế
- [ ] Báo cáo cuối kỳ, slide, tập demo, quay video dự phòng
- [ ] Đổi mật khẩu admin trong `.env` (đang là `admin123`)
- [ ] Giai đoạn 5 (xem dưới)

### Giai đoạn 5 – lên 3 máy thật (chưa bắt đầu)

**Người dùng chuẩn bị:** 2 máy Windows của mình (KHÔNG dùng thiết bị đang có sẵn trong tailnet); trên cả 3 máy: Docker Desktop (WSL2) cùng phiên bản, Git, Node.js, Tailscale cùng tài khoản; gửi IP Tailscale + RAM/CPU. PowerShell quyền admin:

```powershell
New-NetFirewallRule -DisplayName "CinemaDS cluster" -Direction Inbound -Protocol TCP -LocalPort 8080,3000,5432,5672,6379,26379,4369,25672,15672,15692,2379,2380,8008,9101,9102 -RemoteAddress 100.64.0.0/10 -Action Allow
powercfg /change standby-timeout-ac 0
w32tm /resync
```

Chép `.env` giống hệt sang 2 máy (USB / Taildrop, không commit).

**Phải sửa trong mã** (chỉ đổi `mayN.env` là CHƯA đủ):
- `compose.cluster.yml` gán `ipv4_address: ${SELF_IP}` trên mạng Docker chung một máy – không làm được với IP Tailscale. Cần file compose cho máy thật: bỏ mạng ảo, publish đủ cổng ra Windows.
- Chọn máy chạy cổng thanh toán + giám sát; đổi IP ghi cứng trong `monitoring/prometheus.yml` và datasource Grafana.
- Kịch bản `scenarios/` và `cum.mjs` điều khiển cả 3 "máy" bằng Docker tại chỗ → phải sửa.
- Cập nhật README.

**Thứ tự:** (1) thử kết nối, gồm việc container gọi được IP Tailscale của chính máy nó; (2) etcd → PostgreSQL → Redis + Sentinel → RabbitMQ; (3) Booking, Nginx, Worker, Listener, giám sát; (4) demo với `tailscale down`, đo lại.

**Rủi ro:** NAT của Docker Desktop (nhất là RabbitMQ), chưa thử. Dự phòng: VM Ubuntu trên mỗi máy (~4 GB RAM/VM). Giữ bản giả lập để bảo vệ nếu máy thật trục trặc.

---

## Nhật ký

### 15/12/2026 (lần 17) – Push lên GitHub, sửa cho CI xanh
- Push nhánh `hoan-thien-san-pham`. CI hỏng lần lượt vì: (1) YAML sai cú pháp (tên bước / lệnh chứa `: ` không đặt trong ngoặc kép); (2) **lỗi thật của sản phẩm**: báo cáo doanh thu lấy "hôm nay" theo giờ UTC nhưng gom doanh thu theo giờ Việt Nam → từ 00:00 tới 07:00 sáng giờ Việt Nam báo cáo mặc định bỏ sót toàn bộ doanh thu hôm nay (CI chạy lúc 01:07 sáng nên lộ ra). Sửa `reportService.js` tính ngày theo `Asia/Ho_Chi_Minh`.
- CI: mọi bước test chạy qua `scripts/ci-step.mjs` – hỏng thì ghi đoạn log cuối thành annotation GitHub (đọc được không cần đăng nhập). Lần hỏng đầu ở bước kịch bản không còn log để biết nguyên nhân; các lần sau đạt.
- Kết quả: CI xanh cả 8 bước (dựng 19 container, unit, tích hợp, tải D2, kịch bản D7/D8/D16–D18).
- Trên máy: các script `.sh` / `.conf` trong thư mục làm việc từng bị đổi sang CRLF → Sentinel và Redis không khởi động được (`set: illegal option -`). Khôi phục bằng `git checkout -- .` (không có khác biệt nội dung, chỉ khác xuống dòng); `.gitattributes` đã giữ LF trong git.
- Lưu ý: repo GitHub đang công khai và có `docs/Distributed_Systems_4.pdf` (giáo trình, có thể có bản quyền) – nên chuyển repo sang riêng tư hoặc gỡ file.

### 14/12/2026 (lần 16) – Đánh giá hiện trạng, chuẩn bị giai đoạn 5 (chưa sửa mã)
- **Đánh giá nếu dừng ở một máy:** đủ cho đồ án môn học. Cơ chế phân tán chạy thật, nhưng 3 "máy" chung phần cứng và đồng hồ, không có độ trễ mạng, NAT hay tường lửa → khi bảo vệ nói "thiết kế cho 3 máy, kiểm chứng trên cụm giả lập".
- **Chưa đạt mức sản phẩm thật:** thanh toán giả lập; chưa có HTTPS (camera soát vé chỉ chạy qua localhost); mật khẩu admin và tài khoản demo mặc định; chưa sao lưu database; chưa gửi email / quên mật khẩu; chưa thử tải kéo dài.
- **Đính chính:** giai đoạn 5 cần sửa compose, giám sát và kịch bản, không chỉ file env (chi tiết ở mục 7).

### 14/12/2026 (lần 15) – Làm xong giai đoạn 4 (cụm giả lập 3 máy + Patroni + giám sát)
- **Cụm giả lập** (`cluster/`): một `compose.cluster.yml` cho cả 3 máy + `may1/2/3.env`; mỗi "máy" là một network namespace (container `cds-mayN`, `network_mode: service:may`) có MỘT IP 172.29.0.1N, mỗi thành phần một cổng – giống máy thật có một IP Tailscale, nên địa chỉ lấy từ file env (đính chính ở lần 16: giai đoạn 5 còn phải sửa compose). `cluster/cum.mjs`: up, status, may-chet/may-song, **mat-mang/noi-mang** (`docker network disconnect` = tailscale down), stop, down. Phần "ngoài cụm" (`compose.ngoai.yml`): cổng thanh toán + giám sát. Bản một máy giữ nguyên làm dự phòng; hai bản không chạy cùng lúc (4 CPU).
- **Hạng mục 8c – Patroni + etcd** (`postgres-patroni/`): PostgreSQL 16 + Patroni 4 (pip), etcd 3.5 × 3; ttl 30, loop_wait 10, `synchronous_mode`, pg_rewind, `wal_sender_timeout 10s`; schema + seed chạy qua post_bootstrap. Ứng dụng (`infra/db.js`, bản sao trong worker) hỏi Patroni `/cluster`, **xác nhận bằng `/primary`** trên chính nút đó, đổi pool khi bản chính đổi; đọc danh mục/báo cáo từ bản phụ tại chỗ (`readPool`).
- **Lỗi chỉ lộ ra khi cắt mạng thật (D10, D11) – đã sửa:**
  1. Worker trên máy vừa nối mạng lại đọc đơn từ **bản chính cũ đã hạ cấp** (Patroni tại chỗ còn báo "leader là tôi"), thấy "không tồn tại", ACK bỏ job → đơn kẹt PENDING. Sửa: xác nhận `/primary`; worker kiểm tra đơn bằng `SELECT … FOR UPDATE` (bị từ chối trên bản chỉ đọc); không thấy đơn = lỗi tạm thời, không bỏ job.
  2. Câu lệnh SQL treo vô hạn trên kết nối tới máy bị cắt mạng (không có gói RST) → `query_timeout 10s`, TCP keepalive.
  3. Bản phụ **đồng bộ** bị cắt mạng → mọi lệnh ghi trên bản chính treo tới `wal_sender_timeout` (60 s mặc định) → hạ 10 s (`patronictl edit-config` cho cụm đang chạy).
  4. Nginx coi 503 ("cụm đang chuyển đổi") là server hỏng → loại cả 3 server → 502 hàng loạt; read timeout 15 s cũng bị tính là hỏng. Sửa: `proxy_next_upstream error timeout` (bỏ http_502/503), `proxy_read_timeout 30s`, ứng dụng chờ bản chính tối đa 8 s rồi trả 503.
  5. RabbitMQ: khi bị cắt mạng, Erlang mất ~`net_ticktime` (60 s) mới biết nút chết → hạ 20 s (leader queue chuyển sau 63 s → ~33 s).
  6. Redis: tiến trình Redis chết nhưng máy còn sống → kết nối bị từ chối ngay, 4 lần thử hết trong 0,5 s → lỗi trước khi có master mới; master mới chưa có replica đồng bộ → `NOREPLICAS` tới ~9 s. Sửa: thử lại tối đa 20 lần (≤ 1 s/lần), gửi lại lệnh khi `READONLY`/`NOREPLICAS`.
  7. Worker đếm cả lỗi "hạ tầng đang chuyển đổi" vào số lần thử → đơn vào DLQ và FAILED oan → nay chờ và trả lại hàng đợi, không tính lần thử.
- **Hạng mục 7 – giám sát:** prom-client `/metrics` ở Booking (cổng 3000), Worker (9101), Listener (9102); redis_exporter, plugin Prometheus của RabbitMQ (15692, per-object), `/metrics` của Patroni và etcd. Prometheus thu 22 nguồn mỗi 5 giây; Grafana (http://localhost:3300) dashboard sinh bởi `monitoring/gen-dashboard.py`: **dòng thời gian vai trò chính** (Redis master, PostgreSQL, etcd leader, listener leader), request/giây theo máy, mã trả về, độ trễ giữ ghế p50/p95/p99, kết quả giữ ghế, đơn/giây, hàng đợi, Raft term, timeline PostgreSQL, độ trễ nhân bản. **Correlation ID**: Nginx `$request_id` → `X-Request-Id` → log Booking, cột `bookings.request_id` (migration 003), job outbox, `correlationId` tin RabbitMQ → log Worker; `node scripts/trace.mjs <id>` gom log mọi container. **Tracing**: OpenTelemetry auto-instrumentation (http, express, pg, ioredis, amqplib, undici) → Jaeger 2.1 (http://localhost:16686); một lượt mua vé = 1 trace ~44 span qua `booking-may2` → RabbitMQ → `worker-may1` (thấy rõ cổng thanh toán chiếm 811 ms). Lệnh chạy ngầm (nhịp tim, relay, hỏi Patroni) không tạo trace rác (`requireParentSpan`).
- **Kết quả (bản cụm):** 16/16 unit, 21/21 tích hợp, 7/7 kịch bản. D7: master mới sau 4–6 s, 0 request lỗi. D10 (cắt mạng máy giữ Redis master [+ bản chính PG]): phía đa số bầu lại sau ≤ 36 s, phía bị cô lập Redis `NOREPLICAS` / RabbitMQ tự dừng / PostgreSQL chỉ đọc (không split brain), 1 lỗi / ~1.100 request, 0 trùng, 0 đơn kẹt. D11: Patroni bầu bản chính mới sau 32,8–37,8 s (timeline +1), không ghi được ~25–35 s (1–14 lỗi, 503 rõ ràng), **5/5 vé đã PAID trước sự cố còn nguyên**, bản cũ tự về làm bản phụ sau ~4 s. Tải D2 trên cụm (~35 container / 4 CPU): 0 trùng, ~440–470 request/giây khi bật tracing, ~490–610 khi tắt (`OTEL_SDK_DISABLED=true`) → tracing tốn ~10–25 %; bản một máy ~770–840.
- Bản một máy vẫn đạt 16 unit + 21 tích hợp + 5 kịch bản sau mọi thay đổi (tracing tự tắt khi không có Jaeger).

### 14/12/2026 (lần 14) – Làm xong giai đoạn 3 (Redis Sentinel + cụm RabbitMQ)
- **Redis: 3 nút (1 master + 2 replica) + 3 Sentinel** thay cho 1 Redis. Khác kế hoạch (2 nút): với `min-replicas-to-write 1` mà chỉ 2 nút thì chết replica là master từ chối ghi → nút nào chết cũng dừng hệ thống; 3 nút chịu được 1 nút bất kỳ (và khớp 3 máy ở giai đoạn 5). Mỗi nút bật AOF + volume riêng (master khởi động lại nhanh hơn thời gian Sentinel phát hiện mà không có dữ liệu thì replica đồng bộ theo → mất sạch). Vai trò master/replica nhớ trong `/data/redis.conf` (Sentinel CONFIG REWRITE), file sentinel cũng trong volume. Script `redis/start-redis.sh`, `start-sentinel.sh`; `.gitattributes` giữ LF cho `*.sh`, `*.conf`.
- **Lỗi lớn gặp khi demo D7 lần đầu: Sentinel không bao giờ failover** (chỉ `+sdown`, không `+odown`). Nguyên nhân: Sentinel tra tên miền ĐỒNG BỘ; container đã dừng thì DNS Docker không trả lời (~4 giây mỗi lần) → sentinel đứng hình, không trả lời nhau. Sửa: mạng project cố định `172.28.10.0/24`, IP tĩnh cho redis (.11–.13), sentinel (.21–.23), rabbitmq (.31–.33), `resolve-hostnames no`, client nối bằng IP (cũng là cách làm của giai đoạn 5 với IP Tailscale). Trang Vận hành đổi IP → tên qua biến `INFRA_NAMES`. Client RabbitMQ cũng dùng IP vì lý do tương tự (Node tra DNS trên threadpool 4 luồng).
- Client: `infra/redisOptions.js` (ioredis sentinel, `failoverDetector`, `reconnectOnError` cho READONLY); Booking, Worker, Listener đều nối qua Sentinel. Sau khi giữ ghế gọi `WAIT 1 100`. Lỗi Redis trong lúc chuyển (MaxRetries, READONLY, NOREPLICAS…) → 503 "đang chuyển đổi".
- **RabbitMQ: 3 nút** (`rabbitmq/cluster.conf`: classic_config, `pause_minority`, tự bổ sung bản sao quorum), cùng Erlang cookie trong `.env`. Mọi hàng đợi (kể cả DLQ) là quorum (3 bản sao). Booking (`infra/mq.js`) và Worker nối lại ngay trong process sang nút khác (trước đây `process.exit(1)`), publish chờ xác nhận tối đa 3 giây. `/health` không còn đánh bản Booking là chết khi RabbitMQ lỗi (nhờ Outbox vẫn nhận đơn) – báo `degraded`.
- **Tắt busy-wait của Erlang** (`+sbwt none …`): lúc rảnh mỗi nút RabbitMQ ngốn 30–85% CPU, làm tải D2 tụt còn ~590 request/giây; sau khi tắt còn < 1% CPU.
- Unit test chạy TRONG container `booking-1` (`npm run test:unit` = `docker compose exec -T booking-1 npm test`) vì Redis giờ nằm sau Sentinel trong mạng Docker. Image booking có thêm thư mục `tests/`.
- Trang Vận hành: khung "Hạ tầng dữ liệu" (Redis master, vai trò từng nút, số sentinel sống, epoch; RabbitMQ số nút, leader + bản sao của queue payments, bản Booking đang nối nút nào).
- **Kết quả:** **D7** – tắt master giữa lúc 6 khách thao tác: Sentinel bầu master mới sau 4,4–6,3 giây (3 lần chạy), **0 request lỗi** (lệnh được ioredis giữ lại, chậm tối đa ~6 giây), 59 đơn tạo trong lúc đó đều PAID, 0 ghế 2 vé, Expiry Listener vẫn nhận sự kiện hết hạn trên master mới, master cũ quay lại làm replica sau ~4,5 giây, không bản Booking nào bị khởi động lại. **D8** – dừng leader của queue: leader mới, 3 tin còn nguyên; dừng thêm 1 nút (mất đa số): API vẫn trả 202 trong 14 ms, job nằm trong outbox; bật lại → relay gửi hết sau 7 giây; bật worker → 6/6 PAID. 16/16 unit, 21/21 tích hợp, D16–D18 vẫn đạt. Tải D2: 0 trùng, ~770–840 request/giây, p50 ≈ 170–190 ms (giai đoạn 2: ~950; chậm hơn do nhân bản Redis + AOF và 19 container trên 4 CPU).
- Chuyển hạ tầng: hàng đợi RabbitMQ cũ đã kiểm tra trống trước khi gỡ `cds-rabbitmq`, `cds-redis` (gỡ bằng `--remove-orphans`). Volume cũ `cinema-booking_mqdata` không còn dùng, có thể xóa tay. Dữ liệu Redis cũ (phiên đăng nhập, lượt giữ) không chuyển → người dùng đăng nhập lại.

### 14/12/2026 (lần 13) – Làm xong giai đoạn 2 (chịu lỗi trong code)
- Commit giai đoạn 0 + 1 + giao diện (`458d81e`) trước khi làm tiếp.
- **Hạng mục 1 – Transactional Outbox:** bảng `outbox`; `createBooking` ghi đơn + job trong một transaction, gửi ngay sau commit; mọi bản Booking chạy relay 2 giây/lần (`FOR UPDATE SKIP LOCKED`, dòng cũ hơn 5 giây); job dọn đơn PENDING quá 10 phút → FAILED + nhả ghế. Hủy vé / thử hoàn tiền lại cũng đi qua outbox (cùng lỗi ghi kép). Nút "Làm sập bản Booking sau khi ghi đơn" (`ALLOW_CHAOS=1`) → demo D19. Lỗi gửi RabbitMQ không còn làm đơn FAILED + 503: đơn vẫn 202, relay gửi sau.
- **Hạng mục 2:** phân quyền đã có từ F1. Thêm rate limit phân tán (`middleware/rateLimit.js`, cửa sổ 1 giây theo giờ Redis: giữ ghế 10/s, thanh toán 5/s); **mỗi người một lượt giữ mỗi suất** (key `userhold:`, giữ ghế không kèm holdToken thì gộp vào lượt đang mở – trong Lua); mật khẩu và secret chuyển sang `.env` (`.env.example` commit, `.env` bị ignore; compose báo lỗi nếu thiếu).
- **Hạng mục 3:** fencing token = max(bộ đếm + 1, giây Redis × 1000) – làm luôn điều chỉnh của giai đoạn 3 để token không lùi khi failover. Token lưu trong lượt giữ, đơn (`bookings.fence_tokens`) và job. Worker: ghim khóa (`PAYING:{token}`, 60 giây) → trừ tiền → transaction ghi `seat_fence` chỉ khi token lớn hơn → vé → SOLD. Khóa đã hết hạn mà chưa ai giữ lại thì vẫn cho ghim (không có ai hợp lệ hơn) → D5 vẫn PAID. Cờ bật/tắt fencing + "gia hạn khi thanh toán" trên trang Vận hành. Worker gặp đơn đã FAILED mà lỡ trừ tiền → hoàn tiền.
- **Hạng mục 4:** `payment-worker-1/2`, `expiry-listener-1/2`. Listener bầu leader bằng lease (`leader:expiry`, 10 giây, gia hạn 3 giây; tắt êm thì trả lease). Quét đối chiếu: Lua giữ ghế ghi ghế vào tập `expiry:known`, mọi nơi đã tự báo "ghế trống" thì xóa khỏi tập, leader duyệt tập 30 giây/lần + khi vừa lên leader (kiểm tra + xóa trong một Lua). Đồng hồ chung: hết hạn lượt giữ tính bằng `TIME` trong Lua; API trả `ttlMs`, trình duyệt đếm ngược theo đó; `iatMs` của JWT và mốc thu hồi cũng dùng giờ Redis. Trang Vận hành có thẻ worker/listener (★ LEADER), outbox, 429, số ghế báo lại.
- **Database cũ không bị xóa:** chạy `db/migrations/002-giai-doan-2.sql` + đổi mật khẩu Postgres/RabbitMQ cho khớp `.env`.
- **Kiểm thử:** 16/16 unit (thêm 4: đồng hồ Redis, một lượt giữ mỗi suất, fencing tăng dần, ghim khóa); 21/21 tích hợp (thêm `tests/giai-doan-2.test.mjs`: outbox làm sập thật một bản → 502 → bấm lại → PAID nhờ relay; rate limit 429 đến từ ≥ 2 bản; gộp lượt giữ; ttlMs; phân quyền; nhịp tim). Kịch bản `scenarios/` (dùng docker): **D16** fencing TẮT → An (khóa hết hạn) lấy mất ghế của Bình, BẬT → An FAILED không bị trừ tiền, Bình PAID; **D17** `docker kill` leader → bản kia lên thay sau 9,6 giây, tắt cả 2 listener lúc ghế hết hạn → bật lại được báo bù; **D18** `docker kill` worker giữa lúc trừ tiền → bản kia PAID, cổng chỉ 1 lệnh trừ. Tải D2: BẬT khóa 100/100 ghế, 0 trùng, ~950 request/giây, p50/p95 ≈ 150/550 ms; TẮT khóa 17 ghế trùng.
- **Sửa phát hiện khi đo:** (1) suất mẫu 1 đã qua giờ chiếu (seed tạo theo giờ lúc khởi tạo DB) → `rush.js` tự tạo suất riêng "Kiểm thử tải" (phim ẩn, Phòng 1); (2) `rush.js` đếm sai "trùng" khi một người bấm lại ghế của chính mình (giờ được gộp vào lượt giữ, trả 201) → nay đếm số NGƯỜI khác nhau mỗi ghế, chỉ tính ghế có trong `addedSeatIds`.
- CI: tạo `.env` từ mẫu, test tích hợp chạy tuần tự (`--test-concurrency=1`), thêm bước `npm run scenarios`.

### 03/12/2026 (lần 12) – Làm lại giao diện
- Hệ thống giao diện mới trong `frontend/assets/style.css`: font Be Vietnam Pro, bộ màu nền tối + điểm nhấn vàng, icon SVG nội tuyến (`App.icon`), poster tự sinh theo tên phim khi chưa có ảnh (`App.poster`), toast (`App.toast`), header dính có menu người dùng và nút menu cho điện thoại.
- Trang chủ: phim nổi bật + thanh chọn ngày + suất chiếu theo ngày. Chọn ghế: màn hình cong, ghế tự co vừa điện thoại, khung tóm tắt có chip ghế, đồng hồ dạng thanh, chi tiết giá. Vé điện tử dạng cuống vé có răng cưa + QR. Soát vé: kết quả chữ to theo màu. Quản trị: thanh bên trái nhóm theo mục. Đăng nhập: 2 cột, bấm tài khoản demo để điền sẵn.
- API thêm `posterUrl` cho sơ đồ ghế và Vé của tôi. Kiểm tra bằng ảnh chụp Edge headless (playwright-core trong scratchpad), 14/14 test tích hợp vẫn pass.

### 03/12/2026 (lần 11) – Làm xong giai đoạn 0 + 1 (nhánh git `hoan-thien-san-pham`, chưa commit)
- **Giai đoạn 0 (S1–S10):** lượt giữ ghế thành Redis Set + Lua nguyên tử (thêm / nhả / đóng băng khi thanh toán); consumer cho 2 DLQ; ngừng bán 15 phút trước giờ chiếu; tắt êm (ngừng nhận kết nối TCP mới bằng `net.Server#close`, Nginx `keepalive_timeout 4s`); `/health` kiểm tra Redis + PostgreSQL + RabbitMQ, compose có healthcheck; sơ đồ ghế không lộ người giữ; `package-lock.json` + `npm ci` + chạy bằng user `node`; `.gitignore`, bỏ file `.bkp` khỏi git; 12 unit test + 14 test tích hợp + GitHub Actions. **S8 chưa xong**: ảnh `docs/*.png` vẫn thiếu (cần xuất từ draw.io bằng tay); README đã bỏ link ảnh hỏng.
- **Giai đoạn 1 (F1–F7):** tài khoản thật (bcrypt, access 15 phút + refresh 7 ngày trên Redis, thu hồi tức thì bằng mốc `revoked_before` theo ms, khóa đăng nhập sau 5 lần sai); Vé của tôi; QR ký HMAC + trang soát vé (compare-and-set); trang quản trị 8 tab (suất chiếu có ràng buộc EXCLUDE chống trùng phòng, phim + poster lưu trong DB, phòng + trình sửa sơ đồ ghế, đơn hàng, người dùng, báo cáo + CSV, nhật ký, cổng thanh toán); hủy vé + hoàn tiền dạng Saga qua hàng đợi `refunds`; service mới `payment-gateway` (idempotency key, chế độ treo / từ chối để demo). Cache suất chiếu được xóa trên mọi bản qua Redis Pub/Sub `catalog_changed`.
- **Đổi tên container** hạ tầng sang `cds-postgres`, `cds-redis`, `cds-rabbitmq`, `cds-nginx` vì Docker trên máy có project khác (Cinema_Management, `cinema-lan-b-*`) đang dùng tên `cinema-redis`, `cinema-postgres`. Không đụng project đó.
- **Kết quả đo:** 12/12 unit, 14/14 tích hợp; D2 5.000 request: 0 ghế trùng, ~890–920 request/giây (giảm từ ~1.050 do mỗi request kiểm tra thêm mốc thu hồi trên Redis); tắt booking-2 giữa lúc 30.000 request: 0–4 lỗi 502 (trước khi sửa: 7–89). Docker trên máy chỉ có 4 CPU / ~4 GB RAM, dùng chung với project kia → cần tăng trước giai đoạn 4.
- Tài khoản demo: `admin@cinema.local`/`admin123`, `staff@cinema.local`/`staff123`, `an@` và `binh@cinema.local`/`123456`.

### 03/12/2026 (lần 10)
- Rà soát dự án dưới góc nhìn hệ phân tán: tầng ứng dụng đã phân tán, nhưng Redis, PostgreSQL, RabbitMQ, Nginx, expiry-listener mỗi thứ chỉ 1 bản trên 1 máy. Tìm thêm 4 lỗi: đơn PENDING có thể kẹt (ghi DB rồi mới gửi RabbitMQ), khóa không có fencing token, `expiresAt` dùng đồng hồ từng server, API `/admin/*` không cần đăng nhập.
- Viết **kế hoạch hoàn thiện** trên Claude Docs: https://claude.ai/artifact/SwfhrePg7Uvg1oWQSCVLG1. Gồm 8 hạng mục chia 4 giai đoạn: (1) Outbox, (2) bảo mật admin + rate limit, (3) ghim khóa + fencing token, (4) 2 worker, 2 listener bầu leader, giờ Redis, (5) Redis Sentinel + demo D7, (6) RabbitMQ quorum queue + demo D8, (7) giám sát, (8) Postgres replica, Swarm. Mỗi hạng mục có vấn đề, kịch bản lỗi, cách làm, file sửa, kiểm thử, câu hỏi bảo vệ. Chưa sửa code.
- Cùng ngày: đổi hạng mục 8 sang **cluster 3 máy đối xứng nối qua Tailscale** (người dùng đã có 3 máy trên Tailscale). Mỗi máy 8 container: nginx, booking, worker, listener, redis, sentinel, rabbit, pg, tổng 24 + giám sát. Cả 3 máy chạy Windows → **không dùng Swarm**: mỗi máy chạy `docker compose` riêng (Docker Desktop), publish cổng, các máy gọi nhau qua IP Tailscale; Redis/Sentinel cần `announce-ip`, RabbitMQ đặt nodename + `extra_hosts` (phần dễ lỗi nhất, thử sớm). Redis master ở máy 1, PostgreSQL primary ở máy 2. Dự phòng: VirtualBox + Ubuntu + Swarm.
- Cùng ngày: người dùng yêu cầu **không cắt bớt vì thời gian** → giai đoạn 4 thành bắt buộc; thêm **hạng mục 8c: PostgreSQL tự bầu bản chính bằng Patroni + etcd** (3 etcd, `ttl 30`, `synchronous_mode` để không mất vé, ứng dụng tìm bản chính qua `GET :8008/primary`), demo D11. Cụm cuối cùng: 27 container (mỗi máy 9) + giám sát. Sau 8c mọi service có bản chính đều tự bầu: Redis (Sentinel), RabbitMQ (Raft), PostgreSQL (Patroni/etcd), Listener (lease Redis).
- Cùng ngày: **đánh giá code** (đọc toàn bộ) → 10 lỗi mới S1–S10: ghi đè danh sách ghế của lượt giữ (`holdService.js`, race condition), đơn vào DLQ nằm PENDING mãi, không kiểm tra giờ chiếu, tắt server làm rơi request, `/health` giả, lộ tên người giữ ghế, không có `package-lock.json`, **thiếu ảnh `docs/kien-truc.png`, `flow-dat-ve.png`, `trang-thai-ghe.png` trên ổ đĩa**, không có `.gitignore`, test mỏng. Người dùng muốn **hoàn thiện sản phẩm trước** (chưa có admin, Vé của tôi, QR, mật khẩu), rồi mới cấu hình 3 máy. Kế hoạch sắp lại thành **6 giai đoạn**: 0 Sửa nền (S1–S10) → 1 Sản phẩm (F1 tài khoản + 3 vai, F2 Vé của tôi, F3 QR + soát vé, F4 admin, F5 hủy vé/Saga, F6 báo cáo, F7 cổng thanh toán giả lập) → 2 Chịu lỗi trong code (hạng mục 1–4) → 3 Sentinel + RabbitMQ quorum → 4 Cụm giả lập 3 nhóm trên máy này + Patroni + giám sát → 5 Lên 3 máy thật. Giả định: thanh toán giả lập, hủy trước 2 giờ hoàn 100%, frontend HTML/JS thuần. Máy này: 16 GB RAM, 12 luồng. Thêm quy tắc chọn số bản (stateless ≥ 2, primary/replica ≥ 2, bỏ phiếu = 3) và demo D10 (`tailscale down` để cô lập một máy).

### 04/11/2026 (lần 9)
- Viết `sodo.md` → `sodo.docx`: diễn giải 3 sơ đồ trong `docs/so-do-du-an.drawio` (cách đọc, từng bước theo làn, 4 đường quay lại, các thành phần và kết nối, ý nghĩa với môn học). Tạo lại: `python tools/md2docx.py sodo.md sodo.docx`.
- Sửa `tools/md2docx.py`: danh sách đánh số giữ đúng số đã viết, vì kiểu List Number của Word đánh số nối tiếp trong cả file.

### 04/11/2026 (lần 8)
- Viết tài liệu **kịch bản thuyết trình demo** trên Claude Docs: https://claude.ai/artifact/7DFeKM7Kh3RzxKMmkLohp4. Gồm chuẩn bị trước buổi demo, mở đầu + sơ đồ kiến trúc, D1–D6 (thao tác / lời nói mẫu / điểm hệ phân tán), câu hỏi hay gặp, kết luận, bảng xử lý sự cố.

### 04/11/2026 (lần 7)
- Người dùng thấy bản lần 6 sơ sài → bổ sung, vẫn giữ đen trắng + chiều ngang:
  - Trang 1 chia **5 làn** (Trình duyệt / Booking Server / Redis / RabbitMQ + Worker / PostgreSQL), bước nằm ở làn của thành phần chạy nó. Thêm: Lua khóa nguyên khối, Pub/Sub báo mọi trình duyệt, chọn thêm/bỏ ghế (tối đa 8), Idempotency-Key, kiểm tra + gia hạn lượt giữ, Expiry Listener, đơn PENDING, hàng đợi payments, UNIQUE, thử lại 3 lần → DLQ. 4 đường "chọn lại" chạy phía trên cùng.
  - Trang 3 tách mũi tên có nhãn: HTTP + WebSocket, chia đều, khóa ghế/Pub/Sub/nhịp tim, đọc phim/ghi đơn, gửi job, khóa hết hạn, lấy job/ACK, ghi vé.
  - Trang 2 giữ nguyên.

### 03/11/2026 (lần 6)
- Vẽ lại `docs/so-do-du-an.drawio` theo yêu cầu: **đơn giản, đen trắng, chiều ngang (trái → phải)**. Trang 1 lưu đồ (13 bước hàng chính + 3 nhánh lỗi bên dưới quay về "Bấm chọn ghế", vòng "Chọn thêm ghế" phía trên); trang 2 luồng người dùng (7 màn hình + Dashboard + ghi chú thao tác); trang 3 kiến trúc.
- Script sinh file: `tools/make_drawio.py` (sửa chữ / vị trí trong script rồi chạy `python tools/make_drawio.py docs/so-do-du-an.drawio`, hoặc sửa trực tiếp trong draw.io).

### 03/11/2026 (lần 5)
- Tạo `docs/so-do-du-an.drawio` (3 trang): **Lưu đồ đặt vé** (29 hình: bắt đầu → đăng nhập → chọn ghế → 5 điều kiện rẽ nhánh: đã đăng nhập?, ghế còn trống?, chọn thêm?, thanh toán kịp?, trùng Idempotency-Key?, ghi vé thành công? → kết thúc), **Luồng người dùng** (màn hình đăng nhập, danh sách phim, chọn ghế, đang xử lý, vé, dashboard + các thao tác), **Kiến trúc**.
- Máy chưa có draw.io desktop / extension VS Code → chưa xuất PNG của các trang này; mở bằng app.diagrams.net rồi File → Export as → PNG.

### 03/11/2026 (lần 4)
- Vẽ sơ đồ **flow một lượt đặt vé** (sequence diagram: 7 thành phần Khách A, Booking, Redis, Postgres, RabbitMQ, Worker, Khách B; 21 bước, 5 giai đoạn) – thêm vào đầu mục 6 tài liệu online.
- Xuất 3 sơ đồ ra ảnh `docs/*.png`; `detai.docx` giờ dùng ảnh thật (Hình 1 kiến trúc, Hình 2 flow, Hình 3 vòng đời ghế) thay cho hình ASCII; README hiển thị ảnh kiến trúc + flow.

### 03/11/2026 (lần 3)
- Giao diện: bỏ khung "Sự kiện realtime" ở trang chọn ghế (`seats.html`); chỉ giữ dòng nhỏ "WebSocket nối với: …" trong khung "Vé của bạn" (cần cho demo D1, D4).
- Dashboard: nhật ký sự kiện realtime giờ ghi tên ghế (vd. "booking-2 An giữ F7, F8", "nhả F10 (hết thời gian giữ)"), báo mất kết nối WebSocket, tự ẩn bớt khi bắn tải quá nhiều sự kiện.
- Giải thích chi tiết D4, D5, D6 cho người dùng (cơ chế, dòng thời gian, liên hệ chương 4 và 8, giới hạn) – có thể dùng lại cho báo cáo.

### 03/11/2026 (lần 2)
- Sửa theo phản hồi: **bấm ghế là giữ ngay**, chọn được nhiều ghế (gộp vào một lượt giữ, tối đa 8), bấm lại để bỏ từng ghế; khách khác thấy ghế chuyển vàng tức thì.
  - Server: `holdService.js` viết lại (gộp ghế theo `holdToken`, nhả từng ghế, cờ `paying`), route mới `DELETE /api/holds/:token/seats/:seatId`, `bookingService.js` gọi `markPaying`.
  - Frontend: `seats.html` viết lại (bỏ nút "Giữ ghế", hàng đợi thao tác, nút "Bỏ chọn tất cả").
  - Đã kiểm thử: 3 lần bấm do 3 server khác nhau xử lý vẫn cùng một lượt giữ; người xem khác nhận `seats_held` từng ghế; bỏ 1 ghế → người khác giữ được ngay; đang thanh toán thêm ghế → 409; thanh toán 2 ghế → PAID. Unit test 8/8, tải 5.000 request (bật khóa) → 0 trùng.
- Cập nhật tài liệu đề tài cho khớp code (Claude Doc + `detai.docx`): mục 2, 3 (thêm cột kết quả đo), 4, 5, 6, 7, 8, 9 (thêm bảng kết quả), 11, thêm mục 13 "Khác biệt giữa thiết kế ban đầu và bản cài đặt". Lưu bản nguồn `detai.md` + `tools/md2docx.py`.

### 03/11/2026
- Tìm hiểu môn học từ mục lục giáo trình (9 chương), giải thích ý nghĩa môn, liệt kê 13 đề tài tham khảo kèm độ khó/thời gian/độ khó trình bày.
- Chốt đề tài: **đặt vé xem phim phân tán chống đặt trùng ghế**, ngôn ngữ **Node.js**.
- Viết tài liệu đề tài chi tiết (Claude Doc, có sơ đồ kiến trúc + sơ đồ trạng thái ghế + code mẫu), xuất ra `detai.docx`.
- Dựng toàn bộ dự án `cinema-booking/` (khoảng 25 file), chạy bằng Docker Compose.
- Kiểm thử: luồng đặt vé, D2 (bật/tắt khóa), D3, D4, D5, D6, realtime giữa các server, 8 unit test – tất cả đạt (số liệu ở mục 4).
- Sửa 2 lỗi hạ tầng (mục 6).
