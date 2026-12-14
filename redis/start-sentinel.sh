#!/bin/sh
# Khởi động một Redis Sentinel (giai đoạn 3, hạng mục 5).
#
# 3 sentinel cùng theo dõi master "mymaster". Một sentinel không nhận được trả lời trong 3 giây thì
# coi master "có thể đã chết" (SDOWN); khi ĐA SỐ (2/3) cùng thấy vậy (ODOWN) thì bầu ra một sentinel
# dẫn đầu (Raft-like, theo epoch), sentinel đó chọn replica tốt nhất, đưa lên làm master và bảo các
# nút còn lại theo master mới. Client (ioredis) hỏi sentinel "master hiện tại là ai" nên tự nối lại.
#
# Biến môi trường: REDIS_PASSWORD, ANNOUNCE_HOST (IP của sentinel này), INITIAL_MASTER (IP master ban đầu).
# Dùng IP, KHÔNG dùng tên miền: sentinel tra tên một cách đồng bộ, nút đã chết thì tra tên treo vài
# giây mỗi lần → sentinel không trả lời được nhau → không đạt đa số → không failover.
#
# Sentinel TỰ GHI file cấu hình (master hiện tại, epoch, các nút đã biết) nên file phải nằm trong
# volume và chỉ tạo ở lần đầu – tạo lại mỗi lần sẽ khiến sentinel quên rằng master đã đổi.
set -e
CONF=/data/sentinel.conf
if [ ! -f "$CONF" ]; then
  cat > "$CONF" <<EOF
port 26379
sentinel resolve-hostnames no
sentinel announce-ip $ANNOUNCE_HOST
sentinel monitor mymaster $INITIAL_MASTER 6379 2
sentinel auth-pass mymaster $REDIS_PASSWORD
sentinel down-after-milliseconds mymaster 3000
sentinel failover-timeout mymaster 10000
sentinel parallel-syncs mymaster 1
EOF
fi
exec redis-sentinel "$CONF"
