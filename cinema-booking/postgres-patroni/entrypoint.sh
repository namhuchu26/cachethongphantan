#!/bin/sh
# Tạo cấu hình Patroni từ biến môi trường rồi chạy Patroni bằng user postgres.
#
# Biến môi trường:
#   NODE_NAME       tên nút (may1, may2, may3)
#   SELF_IP         địa chỉ nút này báo cho các nút khác (giả lập: IP trong mạng Docker; 3 máy thật: IP Tailscale)
#   ETCD_HOSTS      "ip1:2379,ip2:2379,ip3:2379"
#   PG_SUPERUSER_PASSWORD, PG_REPLICATION_PASSWORD
#   POSTGRES_USER, POSTGRES_PASSWORD, POSTGRES_DB   tài khoản + database của ứng dụng (tạo lúc bootstrap)
#
# Các thông số quan trọng (bootstrap.dcs – lưu trên etcd, dùng chung cho cả cụm):
#   ttl 30, loop_wait 10   bản chính gia hạn chìa khóa mỗi 10 giây, chìa khóa hết hạn sau 30 giây.
#                          Bản chính chết → tối đa ~30 giây sau bản khác lấy được chìa khóa và promote.
#   synchronous_mode true  bản chính chờ ÍT NHẤT MỘT bản phụ nhận xong mỗi lần ghi rồi mới báo thành
#                          công → bản phụ được bầu lên chắc chắn có mọi vé đã báo PAID (không mất vé).
#   use_pg_rewind true     bản chính cũ quay lại → tự tua lại dữ liệu cho khớp bản chính mới, làm bản phụ.
#   wal_sender_timeout 10s phát hiện bản phụ đồng bộ mất mạng sau 10 giây (mặc định 60) – xem bên dưới.
#   connect_address        giống announce-ip của Redis: thiếu thì các nút báo cho nhau địa chỉ nội bộ.
set -e
: "${NODE_NAME:?thiếu NODE_NAME}" "${SELF_IP:?thiếu SELF_IP}" "${ETCD_HOSTS:?thiếu ETCD_HOSTS}"

DATA=/var/lib/postgresql/data
mkdir -p "$DATA" /var/run/postgresql
chown -R postgres:postgres "$DATA" /var/run/postgresql
chmod 700 "$DATA"

CONF=/etc/patroni.yml
cat > "$CONF" <<EOF
scope: cinemads
namespace: /cinemads/
name: ${NODE_NAME}

restapi:
  listen: 0.0.0.0:8008
  connect_address: ${SELF_IP}:8008

etcd3:
  hosts: ${ETCD_HOSTS}

bootstrap:
  dcs:
    ttl: 30
    loop_wait: 10
    retry_timeout: 10
    maximum_lag_on_failover: 1048576
    synchronous_mode: true
    postgresql:
      use_pg_rewind: true
      use_slots: true
      parameters:
        wal_level: replica
        hot_standby: "on"
        wal_log_hints: "on"
        max_wal_senders: 10
        max_replication_slots: 10
        wal_keep_size: 256MB
        max_connections: 200
        # Bản phụ ĐỒNG BỘ bị cắt mạng: kết nối nhân bản không đứt ngay, bản chính phải chờ hết
        # wal_sender_timeout (mặc định 60 giây) mới biết → mọi lệnh ghi treo theo (đo ở D10: 27 giây,
        # Nginx 504). Hạ xuống 10 giây để Patroni sớm chuyển vai "đồng bộ" sang bản phụ còn lại.
        wal_sender_timeout: 10s
        wal_receiver_timeout: 10s
  initdb:
    - encoding: UTF8
    - data-checksums
  pg_hba:
    - local all all trust
    - host replication replicator 0.0.0.0/0 scram-sha-256
    - host all all 0.0.0.0/0 scram-sha-256
  post_bootstrap: /usr/local/bin/post-bootstrap.sh

postgresql:
  listen: 0.0.0.0:5432
  connect_address: ${SELF_IP}:5432
  data_dir: ${DATA}/pgdata
  bin_dir: /usr/lib/postgresql/16/bin
  pgpass: /tmp/pgpass
  authentication:
    superuser:
      username: postgres
      password: "${PG_SUPERUSER_PASSWORD}"
    replication:
      username: replicator
      password: "${PG_REPLICATION_PASSWORD}"
    rewind:
      username: postgres
      password: "${PG_SUPERUSER_PASSWORD}"
  parameters:
    unix_socket_directories: /var/run/postgresql

tags:
  nofailover: false
  noloadbalance: false
  clonefrom: false
  nosync: false
EOF
chown postgres:postgres "$CONF"
chmod 600 "$CONF"

exec gosu postgres /opt/patroni/bin/patroni "$CONF"
