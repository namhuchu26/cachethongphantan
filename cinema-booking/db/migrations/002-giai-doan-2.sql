-- Chuyển database ĐÃ CÓ DỮ LIỆU từ giai đoạn 1 sang giai đoạn 2 (không mất dữ liệu).
-- Database tạo mới bằng schema.sql thì KHÔNG cần chạy file này.
--
--   docker exec -i cds-postgres psql -U cinema -d cinema < db/migrations/002-giai-doan-2.sql
--
-- Lưu ý: từ giai đoạn 2, mật khẩu PostgreSQL / RabbitMQ đọc từ .env. Volume cũ vẫn giữ mật khẩu
-- "cinema", nên phải đổi cho khớp .env (thay <mật-khẩu> bằng giá trị trong .env):
--   docker exec cds-postgres psql -U cinema -d cinema -c "ALTER USER cinema PASSWORD '<mật-khẩu>'"
--   docker exec cds-rabbitmq rabbitmqctl change_password cinema '<mật-khẩu>'

ALTER TABLE bookings ADD COLUMN IF NOT EXISTS fence_tokens BIGINT[];

CREATE TABLE IF NOT EXISTS seat_fence (
    showtime_id INT    NOT NULL REFERENCES showtimes(id),
    seat_id     INT    NOT NULL REFERENCES seats(id),
    token       BIGINT NOT NULL,
    PRIMARY KEY (showtime_id, seat_id)
);

CREATE TABLE IF NOT EXISTS outbox (
    id           BIGSERIAL PRIMARY KEY,
    queue        TEXT  NOT NULL CHECK (queue IN ('payments', 'refunds')),
    message_id   TEXT  NOT NULL,
    payload      JSONB NOT NULL,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    published_at TIMESTAMPTZ,
    published_by TEXT,
    attempts     INT NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_outbox_unpublished ON outbox (id) WHERE published_at IS NULL;
