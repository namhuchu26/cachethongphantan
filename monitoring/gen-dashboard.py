# Sinh grafana/dashboards/cinemads.json (dashboard dựng sẵn cho Grafana). Sửa ở đây rồi chạy lại:
#   python monitoring/gen-dashboard.py
import json, os
DS = {"type": "prometheus", "uid": "prometheus"}
panels, y = [], 0
pid = [0]

def nid():
    pid[0] += 1
    return pid[0]

def row(title):
    global y
    panels.append({"type": "row", "title": title, "id": nid(), "collapsed": False, "gridPos": {"h": 1, "w": 24, "x": 0, "y": y}})
    y += 1

def ts(title, targets, x, w=8, h=8, unit=None, desc=None, stack=False):
    p = {"type": "timeseries", "title": title, "id": nid(), "datasource": DS,
         "gridPos": {"h": h, "w": w, "x": x, "y": y},
         "targets": [{"expr": e, "legendFormat": l, "refId": chr(65 + i), "datasource": DS} for i, (e, l) in enumerate(targets)],
         "fieldConfig": {"defaults": {"custom": {"lineWidth": 2, "fillOpacity": 10, "stacking": {"mode": "normal" if stack else "none"}}}, "overrides": []},
         "options": {"legend": {"displayMode": "list", "placement": "bottom"}, "tooltip": {"mode": "multi"}}}
    if unit: p["fieldConfig"]["defaults"]["unit"] = unit
    if desc: p["description"] = desc
    panels.append(p)

def roles(title, expr, x, w=12, h=5, on="chính", off="phụ", desc=None):
    p = {"type": "state-timeline", "title": title, "id": nid(), "datasource": DS,
         "gridPos": {"h": h, "w": w, "x": x, "y": y},
         "targets": [{"expr": expr, "legendFormat": "{{may}}", "refId": "A", "datasource": DS}],
         "fieldConfig": {"defaults": {"mappings": [
             {"type": "range", "options": {"from": 0.5, "to": 1e9, "result": {"text": on, "color": "green", "index": 0}}},
             {"type": "range", "options": {"from": -1e9, "to": 0.5, "result": {"text": off, "color": "#555", "index": 1}}}],
             "color": {"mode": "fixed", "fixedColor": "#555"}},
             "overrides": []},
         "options": {"showValue": "auto", "mergeValues": True, "rowHeight": 0.8, "legend": {"showLegend": False}}}
    if desc: p["description"] = desc
    panels.append(p)

row("Ai đang giữ vai trò chính – nhìn vạch đổi màu là thấy failover (trống = không đọc được: máy chết / mất mạng)")
roles("Redis master (Sentinel)", 'max by (may) (redis_instance_info{role="master"}) or max by (may) (redis_instance_info{role="slave"}) * 0', 0, desc="1 master + 2 replica; 3 Sentinel bầu master mới khi master chết")
roles("PostgreSQL bản chính (Patroni + etcd)", "max by (may) (patroni_primary)", 12, desc="Chìa khóa bản chính trên etcd, ttl 30 giây")
y += 5
roles("etcd leader (Raft)", "max by (may) (etcd_server_is_leader)", 0, w=8)
roles("Expiry Listener leader (lease Redis)", "max by (may) (cinema_listener_leader)", 8, w=8)
roles("Thành phần còn trả lời", 'min by (may) (up{job=~"booking|worker|listener|patroni|etcd|rabbitmq|redis"})', 16, w=8, on="đủ", off="thiếu", desc="0 = có ít nhất một thành phần trên máy đó không trả lời Prometheus")
y += 5

row("Lưu lượng – Booking Server")
ts("Request/giây theo máy", [("sum by (may) (rate(cinema_http_requests_total[30s]))", "{{may}}")], 0, unit="reqps", stack=True)
ts("Mã trả về/giây", [("sum by (status) (rate(cinema_http_requests_total[30s]))", "{{status}}")], 8, unit="reqps",
   desc="409 = ghế đã có người (bình thường khi bắn tải); 429 = rate limit; 503 = cụm đang chuyển đổi")
ts("Độ trễ giữ ghế", [
    ('histogram_quantile(0.5, sum by (le) (rate(cinema_http_request_duration_seconds_bucket{route="/api/showtimes/:id/holds",method="POST"}[1m])))', "p50"),
    ('histogram_quantile(0.95, sum by (le) (rate(cinema_http_request_duration_seconds_bucket{route="/api/showtimes/:id/holds",method="POST"}[1m])))', "p95"),
    ('histogram_quantile(0.99, sum by (le) (rate(cinema_http_request_duration_seconds_bucket{route="/api/showtimes/:id/holds",method="POST"}[1m])))', "p99"),
], 16, unit="s")
y += 8
ts("Giữ ghế/giây theo kết quả", [("sum by (result) (rate(cinema_holds_total[30s]))", "{{result}}")], 0, unit="reqps",
   desc="ok = giữ được; conflict = ghế đã có người (khóa phân tán chặn); rate_limited = vượt hạn mức")
ts("Đơn thanh toán/giây", [("sum(rate(cinema_bookings_created_total[30s]))", "đơn tạo (Booking)"),
                          ('sum by (result) (rate(cinema_worker_jobs_total{queue="payments"}[30s]))', "worker: {{result}}")], 8, unit="reqps",
   desc="infra_wait = worker chờ hạ tầng đang chuyển đổi (không tính là lỗi của đơn)")
ts("Event loop lag (p99) mỗi tiến trình Node", [("max by (server) (nodejs_eventloop_lag_p99_seconds)", "{{server}}")], 16, unit="s")
y += 8

row("Bất đồng bộ – RabbitMQ, Worker, Outbox")
ts("Tin đang chờ trong hàng đợi", [('sum by (queue) (rabbitmq_queue_messages{queue=~"payments|refunds"})', "{{queue}}"),
                                    ('sum by (queue) (rabbitmq_queue_messages_ready{queue=~"payments|refunds"})', "{{queue}} (ready)")], 0)
ts("Thời gian xử lý một đơn (Worker)", [
    ('histogram_quantile(0.5, sum by (le) (rate(cinema_worker_job_duration_seconds_bucket{queue="payments"}[1m])))', "p50"),
    ('histogram_quantile(0.95, sum by (le) (rate(cinema_worker_job_duration_seconds_bucket{queue="payments"}[1m])))', "p95")], 8, unit="s")
ts("Outbox: job do relay gửi thay", [("sum(increase(cinema_outbox_relayed_total[1m]))", "job/phút")], 16,
   desc="Khác 0 nghĩa là có bản Booking chết (hoặc RabbitMQ lỗi) sau khi ghi đơn mà chưa kịp gửi")
y += 8

row("Đồng thuận & nhân bản – đếm số lần bầu lại")
ts("Raft term của queue payments (RabbitMQ)", [('max(rabbitmq_raft_term_total{queue="payments"})', "term")], 0, desc="Tăng 1 mỗi lần bầu leader mới cho queue")
ts("Timeline PostgreSQL (Patroni)", [("max by (may) (patroni_postgres_timeline)", "{{may}}")], 8, desc="Tăng 1 mỗi lần đổi bản chính")
ts("Số lần đổi leader etcd", [("max by (may) (etcd_server_leader_changes_seen_total)", "{{may}}")], 16)
y += 8
ts("Lệnh Redis/giây theo máy", [("sum by (may) (rate(redis_commands_processed_total[30s]))", "{{may}}")], 0, unit="ops")
ts("Replica Redis đang nối vào master", [('max by (may) (redis_connected_slaves * on (may) group_left redis_instance_info{role="master"})', "{{may}}")], 8,
   desc="Master có 0 replica → từ chối ghi (min-replicas-to-write 1, chống split brain)")
ts("Độ trễ nhân bản PostgreSQL (byte)", [
    ("(scalar(max(patroni_xlog_location)) - max by (may) (patroni_xlog_replayed_location)) and on (may) (max by (may) (patroni_primary) == 0)", "{{may}} chậm hơn bản chính"),
], 16, unit="bytes", desc="Bản phụ đồng bộ gần như luôn 0 (synchronous_mode); bản phụ còn lại có thể trễ một chút")
y += 8

dash = {"uid": "cinemads", "title": "CinemaDS – cụm 3 máy", "tags": ["cinemads"], "timezone": "browser",
        "schemaVersion": 39, "version": 1, "refresh": "5s", "time": {"from": "now-15m", "to": "now"},
        "panels": panels}
out = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'grafana', 'dashboards', 'cinemads.json')
open(out, 'w', encoding='utf-8', newline='\n').write(json.dumps(dash, ensure_ascii=False, indent=1))
print(f'{len(panels)} panel → {out}')
