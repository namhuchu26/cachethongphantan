#!/bin/sh
# Patroni gọi script này ĐÚNG MỘT LẦN, trên nút khởi tạo cụm (bootstrap), ngay sau initdb.
# $1 = chuỗi kết nối superuser do Patroni truyền vào. Các nút còn lại nhận dữ liệu qua nhân bản.
# Tạo tài khoản + database của ứng dụng rồi chạy schema.sql, seed.sql (giống bản một máy).
set -e
CONN="$1"
psql "$CONN" -v ON_ERROR_STOP=1 \
  -c "CREATE ROLE \"${POSTGRES_USER}\" LOGIN PASSWORD '${POSTGRES_PASSWORD}'" \
  -c "CREATE DATABASE \"${POSTGRES_DB}\" OWNER \"${POSTGRES_USER}\""
PGPASSWORD="${POSTGRES_PASSWORD}" psql -h 127.0.0.1 -U "${POSTGRES_USER}" -d "${POSTGRES_DB}" -v ON_ERROR_STOP=1 \
  -f /sql/01-schema.sql -f /sql/02-seed.sql
echo "post-bootstrap: đã tạo database ${POSTGRES_DB} và nạp schema + dữ liệu mẫu"
