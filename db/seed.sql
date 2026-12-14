-- Dữ liệu mẫu: 3 phim (tên tự đặt), 2 phòng chiếu, 7 suất chiếu.
-- Tài khoản (admin, nhân viên, khách demo) được Booking Server tạo khi khởi động lần đầu
-- (cần bcrypt để băm mật khẩu) – xem booking-service/src/services/authService.js.

INSERT INTO movies (title, genre, duration_min, description) VALUES
 ('Hành Tinh Cát Đỏ',        'Khoa học viễn tưởng', 148, 'Phi hành đoàn cuối cùng tìm nguồn nước trên một hành tinh sa mạc.'),
 ('Bí Mật Thành Phố Sương',  'Trinh thám',          121, 'Một thám tử trẻ lần theo chuỗi vụ mất tích trong thành phố luôn phủ sương.'),
 ('Chuyến Tàu Nửa Đêm',      'Gia đình, hoạt hình',  98, 'Hai chị em lạc lên chuyến tàu chỉ chạy lúc nửa đêm.');

-- Phòng 1: 10 × 10 = 100 ghế, không lối đi (dùng cho kiểm thử tải 5.000 request vào 100 ghế)
-- Phòng 2: 8 hàng × 13 cột, cột 7 là lối đi giữa → 96 ghế, ghế H1 đang hỏng
INSERT INTO rooms (name, rows, cols) VALUES ('Phòng 1', 10, 10), ('Phòng 2', 8, 13);

INSERT INTO seats (room_id, row_label, col_no, type)
SELECT 1, chr(64 + rw), c, CASE WHEN rw BETWEEN 5 AND 6 THEN 'vip' ELSE 'standard' END
FROM generate_series(1, 10) AS rw CROSS JOIN generate_series(1, 10) AS c
ORDER BY rw, c;

INSERT INTO seats (room_id, row_label, col_no, type)
SELECT 2, chr(64 + rw), c,
       CASE WHEN rw = 8 AND c = 1 THEN 'broken'
            WHEN rw BETWEEN 4 AND 5 THEN 'vip' ELSE 'standard' END
FROM generate_series(1, 8) AS rw CROSS JOIN generate_series(1, 13) AS c
WHERE c <> 7
ORDER BY rw, c;

-- Giờ chiếu tính theo ngày tạo database (giờ Việt Nam). end_at = bắt đầu + thời lượng + 15 phút dọn phòng.
WITH base AS (SELECT date_trunc('day', now() AT TIME ZONE 'Asia/Ho_Chi_Minh') AS d),
plan(movie_id, room_id, offs, price) AS (VALUES
  (1, 1, interval '1 day 19 hours', 90000),
  (1, 2, interval '1 day 21 hours', 90000),
  (2, 1, interval '2 days 18 hours', 80000),
  (2, 2, interval '2 days 20 hours', 80000),
  (3, 1, interval '3 days 9 hours', 70000),
  (3, 2, interval '3 days 15 hours', 70000))
INSERT INTO showtimes (movie_id, room_id, start_at, end_at, price)
SELECT p.movie_id, p.room_id,
       (b.d + p.offs) AT TIME ZONE 'Asia/Ho_Chi_Minh',
       (b.d + p.offs) AT TIME ZONE 'Asia/Ho_Chi_Minh' + make_interval(mins => m.duration_min + 15),
       p.price
FROM plan p CROSS JOIN base b JOIN movies m ON m.id = p.movie_id
ORDER BY p.offs, p.room_id;

-- Suất 7: bắt đầu 90 phút sau khi tạo database, để thử ngay việc mua vé rồi soát vé
-- (soát vé chỉ mở từ 2 giờ trước giờ chiếu). Nếu xem lại sau, admin tạo suất mới trong trang quản trị.
INSERT INTO showtimes (movie_id, room_id, start_at, end_at, price)
SELECT 3, 2, date_trunc('minute', now() + interval '90 minutes'),
       date_trunc('minute', now() + interval '90 minutes') + make_interval(mins => 98 + 15), 60000
WHERE NOT EXISTS (
  SELECT 1 FROM showtimes s WHERE s.room_id = 2
    AND tstzrange(s.start_at, s.end_at) && tstzrange(now() + interval '90 minutes', now() + interval '205 minutes'));
