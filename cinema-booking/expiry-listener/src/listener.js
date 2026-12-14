// EXPIRY LISTENER
// Redis được bật "notify-keyspace-events Ex": mỗi khi một key hết hạn, Redis phát tin
// lên kênh __keyevent@0__:expired. Tiến trình này nghe kênh đó; khi khóa ghế
// seat:{showtimeId}:{seatId} hết hạn, nó báo cho mọi trình duyệt đổi ghế về màu xám.
//
// Đây cũng là cơ chế chịu lỗi: Booking Server chết ngay sau khi giữ ghế thì không ai
// phải dọn dẹp – Redis tự xóa khóa khi hết TTL, listener báo cho mọi người.
//
// HẠNG MỤC 4 – chạy 2 bản (expiry-listener-1, -2) và BẦU LEADER bằng lease trên Redis:
//   - Mỗi bản thử SET leader:expiry {tên} NX PX 10000; bản đang là leader gia hạn 3 giây/lần.
//   - Chỉ leader phát sự kiện "ghế trống". Leader chết → lease hết hạn → sau tối đa 10 giây bản
//     kia lên thay. (Bầu leader dựa trên lease – chương 5 của giáo trình.)
//   - Lỡ hai bản cùng tưởng mình là leader (leader cũ "đứng hình" quá 10 giây) thì chỉ gửi trùng
//     sự kiện "ghế trống" – vô hại vì trình duyệt xử lý idempotent. Việc quan trọng như ghi vé
//     thì có fencing token (hạng mục 3).
//
// QUÉT ĐỐI CHIẾU: Pub/Sub của Redis là "bắn rồi quên" – listener chết đúng lúc khóa hết hạn thì
// tin mất luôn. Mỗi lần giữ ghế, script Lua ghi ghế vào tập expiry:known (trên Redis, nên leader
// mới cũng dùng được). Leader duyệt tập này mỗi 30 giây và ngay khi vừa lên làm leader: ghế nào
// không còn khóa thì xóa khỏi tập và phát lại "ghế trống". Kiểm tra + xóa nằm trong một script
// Lua, nên ghế vừa được giữ lại đúng lúc đó không bị xóa nhầm khỏi tập.
// Trình duyệt cũng tải lại sơ đồ ghế khi WebSocket nối lại.
require('./tracing');                    // giai đoạn 4: OpenTelemetry
const Redis = require('ioredis');
const http = require('http');
const promClient = require('prom-client');
const { Emitter } = require('@socket.io/redis-emitter');

const NAME = process.env.LISTENER_NAME || 'expiry-listener';
// Giai đoạn 3: Redis qua Sentinel. Sau failover, ioredis tự nối sang master mới và tự đăng ký lại
// kênh __keyevent@0__:expired (autoResubscribe). Tin hết hạn rơi vào khoảng chuyển đổi (vài giây) thì
// quét đối chiếu bù lại – vì vậy master MỚI cũng phải bật notify-keyspace-events (xem redis/start-redis.sh).
function redisArgs() {
  const list = process.env.REDIS_SENTINELS;
  if (!list) return [process.env.REDIS_URL || 'redis://localhost:6380', { password: process.env.REDIS_PASSWORD }];
  return [{
    sentinels: list.split(',').map((h) => { const [host, port] = h.trim().split(':'); return { host, port: Number(port || 26379) }; }),
    name: process.env.REDIS_MASTER_NAME || 'mymaster',
    password: process.env.REDIS_PASSWORD,
    failoverDetector: true,
    reconnectOnError: (err) => (/^(READONLY|NOREPLICAS)/.test(err.message) ? 2 : false),
    retryStrategy: (times) => Math.min(times * 200, 1000),
  }];
}
const LEASE_MS = Number(process.env.LEADER_LEASE_MS || 10000);
const RENEW_MS = Number(process.env.LEADER_RENEW_MS || 3000);
const RECONCILE_MS = Number(process.env.RECONCILE_MS || 30000);
const LEADER_KEY = 'leader:expiry';
const SNAPSHOT_KEY = 'expiry:known';

const sub = new Redis(...redisArgs());   // kết nối ở chế độ subscribe chỉ dùng để nghe
const pub = new Redis(...redisArgs());   // kết nối thường: lease, quét, phát sự kiện Socket.IO
const emitter = new Emitter(pub);
const log = (...a) => console.log(new Date().toISOString(), `[${NAME}]`, ...a);

// Giành hoặc gia hạn lease – nguyên tử. 1 = đang là leader.
pub.defineCommand('leaseAcquire', {
  numberOfKeys: 1,
  lua: `if redis.call('GET', KEYS[1]) == ARGV[1] then
          redis.call('PEXPIRE', KEYS[1], ARGV[2]) return 1
        end
        if redis.call('SET', KEYS[1], ARGV[1], 'NX', 'PX', ARGV[2]) then return 1 end
        return 0`,
});
// Đối chiếu một loạt ghế: ghế không còn khóa → bỏ khỏi tập và trả về để báo lại
pub.defineCommand('reconcileBatch', {
  numberOfKeys: 1,
  lua: `local out = {}
        for i = 1, #ARGV do
          if redis.call('EXISTS', 'seat:' .. ARGV[i]) == 0 then
            redis.call('SREM', KEYS[1], ARGV[i])
            table.insert(out, ARGV[i])
          end
        end
        return out`,
});
// Trả lease khi tắt êm – chỉ xóa nếu vẫn là của mình
pub.defineCommand('leaseRelease', {
  numberOfKeys: 1,
  lua: `if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end return 0`,
});

let isLeader = false;
const startedAt = Date.now();

// Số liệu cho Prometheus (giai đoạn 4) – GET :9102/metrics
const metrics = new promClient.Registry();
metrics.setDefaultLabels({ server: NAME });
promClient.collectDefaultMetrics({ register: metrics });
new promClient.Gauge({ name: 'cinema_listener_leader', help: '1 nếu bản này đang là leader', registers: [metrics], collect() { this.set(isLeader ? 1 : 0); } });
const released = new promClient.Counter({ name: 'cinema_listener_seats_released_total', help: 'Ghế đã báo trống', labelNames: ['reason'], registers: [metrics] });
http.createServer(async (req, res) => {
  if (req.url !== '/metrics') { res.writeHead(404).end(); return; }
  res.writeHead(200, { 'Content-Type': metrics.contentType }).end(await metrics.metrics());
}).listen(Number(process.env.METRICS_PORT || 9102));

const CHANNEL = '__keyevent@0__:expired';
const pending = new Map();          // gom các ghế hết hạn cùng lúc thành một sự kiện

function emitReleased(byShowtime, reason) {
  for (const [showtimeId, seatIds] of byShowtime) {
    emitter.to(`showtime:${showtimeId}`).emit('seats_released', {
      showtimeId, seatIds: [...seatIds], by: NAME, reason,
    });
    log(`[${reason}] suất ${showtimeId}: ghế ${[...seatIds].join(',')}`);
    released.inc({ reason }, seatIds.size);
  }
}

function flush() {
  if (isLeader && pending.size) {
    emitReleased(pending, 'expired');
    // Đã báo rồi → bỏ khỏi tập đối chiếu (chỉ khi ghế vẫn trống – Lua kiểm tra lại)
    for (const [st, seats] of pending) pub.reconcileBatch(SNAPSHOT_KEY, ...[...seats].map((x) => `${st}:${x}`)).catch(() => {});
  }
  pending.clear();
}

sub.subscribe(CHANNEL, (err) => {
  if (err) { console.error(err); process.exit(1); }
  log(`đang nghe ${CHANNEL}`);
});

sub.on('message', (_channel, key) => {
  if (!isLeader) return;            // bản dự phòng vẫn nghe nhưng không phát
  const m = /^seat:(\d+):(\d+)$/.exec(key);
  if (!m) return;
  const showtimeId = Number(m[1]);
  if (!pending.has(showtimeId)) pending.set(showtimeId, new Set());
  pending.get(showtimeId).add(Number(m[2]));
  setTimeout(flush, 100);
});

/** Duyệt expiry:known; ghế đã hết khóa mà có thể chưa ai báo → phát lại "ghế trống". */
async function reconcile() {
  const byShowtime = new Map();
  let total = 0;
  let cursor = '0';
  do {
    const [next, members] = await pub.sscan(SNAPSHOT_KEY, cursor, 'COUNT', 500);
    cursor = next;
    if (!members.length) continue;
    const gone = await pub.reconcileBatch(SNAPSHOT_KEY, ...members);
    for (const k of gone) {
      const [st, seat] = k.split(':').map(Number);
      if (!byShowtime.has(st)) byShowtime.set(st, new Set());
      byShowtime.get(st).add(seat);
      total++;
    }
  } while (cursor !== '0');
  if (total) {
    emitReleased(byShowtime, 'reconcile');
    await pub.incrby('stats:reconciled', total);
  }
}

async function tick() {
  let now;
  try {
    now = (await pub.leaseAcquire(LEADER_KEY, NAME, LEASE_MS)) === 1;
  } catch (err) {
    now = false;                     // mất Redis → coi như mất quyền leader ngay
    log('[lease] lỗi:', err.message);
  }
  if (now && !isLeader) {
    isLeader = true;
    log('▶ trở thành LEADER – bắt đầu phát sự kiện ghế hết hạn, quét đối chiếu ngay');
    reconcile().catch((e) => log('[reconcile]', e.message));
  } else if (!now && isLeader) {
    isLeader = false;
    log('■ mất quyền leader – chuyển sang dự phòng');
  }
  pub.set(`node:${NAME}`, JSON.stringify({ name: NAME, kind: 'listener', startedAt, at: Date.now(), leader: isLeader }), 'EX', 6)
    .catch(() => {});
}

tick();
setInterval(tick, RENEW_MS);
setInterval(() => { if (isLeader) reconcile().catch((e) => log('[reconcile]', e.message)); }, RECONCILE_MS);

for (const c of [sub, pub]) c.on('error', (e) => console.error('[redis]', e.message));
// Vừa nối lại (thường là sau failover) → quét đối chiếu ngay, bù các tin hết hạn bị lỡ trong lúc chuyển
sub.on('ready', () => { if (isLeader) reconcile().catch((e) => log('[reconcile]', e.message)); });
process.on('SIGTERM', async () => {
  // Tắt êm: trả lease để bản kia lên thay ngay, không phải chờ 10 giây
  await pub.leaseRelease(LEADER_KEY, NAME).catch(() => {});
  await pub.del(`node:${NAME}`).catch(() => {});
  process.exit(0);
});
