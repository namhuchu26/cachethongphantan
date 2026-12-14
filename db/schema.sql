-- Dữ liệu chính thức của hệ thống. PostgreSQL là "chốt chặn cuối cùng" chống bán trùng ghế.
-- Sửa file này thì phải tạo lại volume: docker compose down -v && docker compose up -d --build

CREATE EXTENSION IF NOT EXISTS btree_gist;   -- cho ràng buộc chống trùng lịch phòng chiếu

-- ---------- Người dùng (F1) ----------
CREATE TABLE users (
    id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    email         TEXT NOT NULL,
    password_hash TEXT NOT NULL,                 -- bcrypt
    full_name     TEXT NOT NULL,
    phone         TEXT NOT NULL DEFAULT '',
    role          TEXT NOT NULL DEFAULT 'customer' CHECK (role IN ('customer', 'staff', 'admin')),
    disabled      BOOLEAN NOT NULL DEFAULT false,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX uq_users_email ON users (lower(email));

-- ---------- Danh mục (F4) ----------
CREATE TABLE movies (
    id             SERIAL PRIMARY KEY,
    title          TEXT NOT NULL,
    genre          TEXT NOT NULL,
    duration_min   INT  NOT NULL CHECK (duration_min BETWEEN 1 AND 600),
    description    TEXT NOT NULL DEFAULT '',
    -- Poster lưu ngay trong database: mọi bản Booking (kể cả trên máy khác) đều đọc được,
    -- và poster được nhân bản cùng dữ liệu. Lưu trên đĩa của một máy thì máy khác không có.
    poster         BYTEA,
    poster_mime    TEXT,
    poster_version INT  NOT NULL DEFAULT 0,
    hidden         BOOLEAN NOT NULL DEFAULT false,
    created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE rooms (
    id   SERIAL PRIMARY KEY,
    name TEXT NOT NULL UNIQUE,
    rows INT  NOT NULL CHECK (rows BETWEEN 1 AND 26),
    cols INT  NOT NULL CHECK (cols BETWEEN 1 AND 40)
);

-- Ô không có dòng trong bảng này = lối đi.
CREATE TABLE seats (
    id        SERIAL PRIMARY KEY,
    room_id   INT  NOT NULL REFERENCES rooms(id),
    row_label TEXT NOT NULL,                      -- A, B, C...
    col_no    INT  NOT NULL,                      -- vị trí cột trong lưới (1-based)
    type      TEXT NOT NULL DEFAULT 'standard' CHECK (type IN ('standard', 'vip', 'broken')),
    UNIQUE (room_id, row_label, col_no)
);

CREATE TABLE showtimes (
    id            SERIAL PRIMARY KEY,
    movie_id      INT NOT NULL REFERENCES movies(id),
    room_id       INT NOT NULL REFERENCES rooms(id),
    start_at      TIMESTAMPTZ NOT NULL,
    end_at        TIMESTAMPTZ NOT NULL,           -- = bắt đầu + thời lượng + dọn phòng
    price         INT NOT NULL CHECK (price >= 0),          -- giá ghế thường (VND)
    vip_surcharge INT NOT NULL DEFAULT 20000 CHECK (vip_surcharge >= 0),
    status        TEXT NOT NULL DEFAULT 'scheduled' CHECK (status IN ('scheduled', 'cancelled')),
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    CHECK (end_at > start_at),
    -- Hai suất chiếu cùng phòng không được chồng giờ. Kiểm tra ngay trong database nên
    -- hai admin ở hai bản Booking khác nhau cùng xếp lịch thì chỉ một người thành công.
    CONSTRAINT no_room_overlap EXCLUDE USING gist (room_id WITH =, tstzrange(start_at, end_at) WITH &&)
        WHERE (status = 'scheduled')
);
CREATE INDEX idx_showtimes_start ON showtimes(start_at);

-- ---------- Đặt vé ----------
CREATE TABLE bookings (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id         UUID NOT NULL REFERENCES users(id),
    showtime_id     INT  NOT NULL REFERENCES showtimes(id),
    seat_ids        INT[] NOT NULL,
    fence_tokens    BIGINT[],                         -- hạng mục 3: fencing token của từng ghế (cùng thứ tự seat_ids)
    hold_token      TEXT NOT NULL,
    status          TEXT NOT NULL DEFAULT 'PENDING'
                    CHECK (status IN ('PENDING', 'PAID', 'FAILED', 'CANCELLING', 'CANCELLED', 'REFUND_FAILED')),
    total           INT  NOT NULL,
    code            TEXT,                             -- mã đặt vé khi PAID
    error           TEXT,
    served_by       TEXT,                             -- bản Booking đã nhận đơn (để demo)
    request_id      TEXT,                             -- giai đoạn 4: correlation ID (X-Request-Id của Nginx)
    idempotency_key TEXT NOT NULL UNIQUE,             -- chống xử lý 1 đơn 2 lần
    payment_ref     TEXT,                             -- mã giao dịch ở cổng thanh toán
    paid_at         TIMESTAMPTZ,
    cancelled_at    TIMESTAMPTZ,
    cancel_reason   TEXT,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_bookings_showtime ON bookings(showtime_id);
CREATE INDEX idx_bookings_user ON bookings(user_id, created_at DESC);
CREATE INDEX idx_bookings_status ON bookings(status);

CREATE TABLE tickets (
    id            SERIAL PRIMARY KEY,
    booking_id    UUID NOT NULL REFERENCES bookings(id) ON DELETE CASCADE,
    showtime_id   INT  NOT NULL REFERENCES showtimes(id),
    seat_id       INT  NOT NULL REFERENCES seats(id),
    price         INT  NOT NULL,
    status        TEXT NOT NULL DEFAULT 'VALID' CHECK (status IN ('VALID', 'CANCELLED')),
    checked_in_at TIMESTAMPTZ,                      -- F3: soát vé
    checked_in_by UUID REFERENCES users(id)
);
-- LỚP BẢO VỆ THỨ HAI: một ghế của một suất chiếu chỉ có tối đa một vé CÒN HIỆU LỰC.
-- Vé đã hủy (F5) giữ lại để tra cứu, và ghế đó bán lại được.
CREATE UNIQUE INDEX uq_ticket_seat ON tickets (showtime_id, seat_id) WHERE status = 'VALID';
CREATE INDEX idx_tickets_booking ON tickets(booking_id);

-- ---------- Fencing token (hạng mục 3) ----------
-- Token lớn nhất đã được dùng để ghi vé cho từng ghế. Worker chỉ được ghi vé khi token của
-- đơn LỚN HƠN token đã lưu: một Worker "đứng hình" lâu rồi chạy tiếp với lượt giữ cũ sẽ bị
-- từ chối, vì sau nó đã có lượt giữ mới hơn (token lớn hơn) chạm vào ghế này.
CREATE TABLE seat_fence (
    showtime_id INT    NOT NULL REFERENCES showtimes(id),
    seat_id     INT    NOT NULL REFERENCES seats(id),
    token       BIGINT NOT NULL,
    PRIMARY KEY (showtime_id, seat_id)
);

-- ---------- Transactional Outbox (hạng mục 1) ----------
-- Job gửi sang RabbitMQ được ghi vào bảng này CÙNG transaction với đơn hàng: có đơn là có job.
-- Sau khi commit, Booking Server gửi ngay (đường nhanh); bản nào chết trước khi gửi thì vòng
-- "relay" của các bản còn lại sẽ gửi thay (SELECT … FOR UPDATE SKIP LOCKED).
CREATE TABLE outbox (
    id           BIGSERIAL PRIMARY KEY,
    queue        TEXT  NOT NULL CHECK (queue IN ('payments', 'refunds')),
    message_id   TEXT  NOT NULL,
    payload      JSONB NOT NULL,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    published_at TIMESTAMPTZ,
    published_by TEXT,                               -- bản đã gửi: "booking-2" hoặc "booking-3 (relay)"
    attempts     INT NOT NULL DEFAULT 0
);
CREATE INDEX idx_outbox_unpublished ON outbox (id) WHERE published_at IS NULL;

-- ---------- Hoàn tiền (F5) ----------
CREATE TABLE refunds (
    id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    booking_id   UUID NOT NULL UNIQUE REFERENCES bookings(id) ON DELETE CASCADE,
    amount       INT  NOT NULL,
    status       TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'SUCCEEDED', 'FAILED')),
    gateway_ref  TEXT,
    error        TEXT,
    requested_by UUID REFERENCES users(id),
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ---------- Nhật ký thao tác quản trị (F4) ----------
CREATE TABLE audit_log (
    id          BIGSERIAL PRIMARY KEY,
    actor_id    UUID,
    actor_email TEXT,
    action      TEXT NOT NULL,
    entity      TEXT NOT NULL,
    entity_id   TEXT,
    detail      JSONB NOT NULL DEFAULT '{}',
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_audit_created ON audit_log(created_at DESC);
