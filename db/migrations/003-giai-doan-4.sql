-- Chuyển database ĐÃ CÓ DỮ LIỆU sang giai đoạn 4 (không mất dữ liệu). Database tạo mới bằng schema.sql
-- thì không cần chạy file này.
--   Bản một máy: docker exec -i cds-postgres psql -U cinema -d cinema < db/migrations/003-giai-doan-4.sql
--   Bản cụm:     chạy trên BẢN CHÍNH (xem trang Vận hành), vd: docker exec -i cds-may2-pg psql -U cinema -d cinema < …
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS request_id TEXT;   -- correlation ID (X-Request-Id của Nginx)
