#!/bin/sh
# Khởi động một nút Redis trong cụm Sentinel (giai đoạn 3, hạng mục 5).
#
# Biến môi trường:
#   REDIS_PASSWORD  mật khẩu (requirepass + masterauth – nút nào cũng có thể thành master)
#   ANNOUNCE_HOST   IP nút này báo cho Sentinel và các nút khác (giai đoạn 5: IP Tailscale)
#   INITIAL_MASTER  rỗng = nút này là master ban đầu; có giá trị (IP) = lần đầu khởi động làm replica của nó
#
# VAI TRÒ được nhớ trong /data/redis.conf (nằm trong volume). Sentinel đổi vai trò bằng REPLICAOF rồi
# CONFIG REWRITE vào file này, nên khởi động lại nút nào cũng giữ đúng vai trò hiện tại. Nếu luôn
# khởi động theo vai trò ban đầu, master hiện tại khởi động lại sẽ thành replica của nút đang là
# replica của nó → không còn master nào.
set -e
CONF=/data/redis.conf
if [ ! -f "$CONF" ]; then
  echo "# Tạo lần đầu bởi start-redis.sh; Sentinel ghi đè vai trò bằng CONFIG REWRITE" > "$CONF"
  if [ -n "$INITIAL_MASTER" ]; then echo "replicaof $INITIAL_MASTER 6379" >> "$CONF"; fi
fi

# Tham số dòng lệnh đè lên file (đổi mật khẩu trong .env là có hiệu lực ở lần khởi động sau).
#   appendonly yes        ghi mọi lệnh xuống đĩa: master khởi động lại không lên với dữ liệu rỗng
#                         (rỗng mà các replica đồng bộ theo thì mất sạch khóa ghế)
#   notify-keyspace-events Ex  sự kiện hết hạn cho Expiry Listener – bật trên MỌI nút vì nút nào cũng có thể thành master
#   min-replicas-to-write 1, min-replicas-max-lag 5
#                         master không thấy replica nào trong 5 giây (bị cô lập) thì TỪ CHỐI GHI,
#                         giảm khả năng "split brain": master cũ bị cắt mạng vẫn nhận khóa ghế
#                         trong khi phía bên kia đã bầu master mới.
exec redis-server "$CONF" \
  --port 6379 \
  --appendonly yes \
  --notify-keyspace-events Ex \
  --requirepass "$REDIS_PASSWORD" \
  --masterauth "$REDIS_PASSWORD" \
  --replica-announce-ip "$ANNOUNCE_HOST" \
  --min-replicas-to-write 1 \
  --min-replicas-max-lag 5
