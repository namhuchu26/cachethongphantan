# PostgreSQL 16 + Patroni (giai đoạn 4, hạng mục 8c).
# Patroni chạy CÙNG container với PostgreSQL: nó khởi động / promote / hạ cấp PostgreSQL theo
# "chìa khóa bản chính" (leader key) lưu trên etcd.
FROM postgres:16

RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 python3-venv curl \
 && python3 -m venv /opt/patroni \
 && /opt/patroni/bin/pip install --no-cache-dir 'patroni[etcd3,psycopg3]>=4.0,<5' \
 && apt-get clean && rm -rf /var/lib/apt/lists/*

COPY entrypoint.sh post-bootstrap.sh /usr/local/bin/
EXPOSE 5432 8008
HEALTHCHECK --interval=5s --timeout=3s --retries=60 CMD curl -fs http://127.0.0.1:8008/liveness || exit 1
ENTRYPOINT ["sh", "/usr/local/bin/entrypoint.sh"]
