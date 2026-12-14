// Kết nối PostgreSQL.
//
// Bản một máy: nối thẳng DATABASE_URL.
// Bản cụm (giai đoạn 4, hạng mục 8c): 3 PostgreSQL do Patroni quản lý, bản chính có thể đổi bất cứ lúc
// nào (máy chết → ~30 giây sau Patroni bầu bản chính mới qua etcd). Ứng dụng hỏi API của Patroni
// (GET /cluster ở bất kỳ nút nào còn sống) xem ai là "leader", tạo pool kết nối tới đó, và hỏi lại khi:
//   - không kết nối được, hoặc bản đó báo "chỉ đọc" (25006 – nó vừa bị hạ xuống làm bản phụ);
//   - định kỳ 5 giây (phát hiện chuyển bản chính chủ động – switchover).
// Thử lại TỰ ĐỘNG chỉ khi chắc chắn câu lệnh CHƯA chạy (chưa kết nối được / bị từ chối vì chỉ đọc).
// Câu lệnh bị ngắt giữa chừng thì không biết đã chạy chưa → báo lỗi (503), khách gửi lại; các thao
// tác ghi quan trọng đều idempotent (Idempotency-Key, kiểm tra trạng thái) nên gửi lại an toàn.
//
// Đọc danh mục (phim, suất chiếu, poster, báo cáo) qua readPool: bản phụ trên CHÍNH máy này nếu nó
// đang nhân bản bình thường – đỡ tải cho bản chính, chấp nhận chậm vài trăm ms (nhất quán cuối cùng,
// chương 7). Mọi thứ liên quan tới ghế, đơn, vé luôn đọc bản chính.
// (Bản sao của booking-service/src/infra/db.js cho Payment Worker – đọc cấu hình từ biến môi trường.)
const { Pool } = require('pg');
const list = (v) => (v || '').split(',').map((u) => u.trim()).filter(Boolean);
const config = {
  serverName: process.env.WORKER_NAME || 'payment-worker',
  databaseUrl: process.env.DATABASE_URL,
  patroniUrls: list(process.env.PATRONI_URLS),
  patroniSelf: process.env.PATRONI_SELF || '',
  selfIp: process.env.SELF_IP || '',
  dbUser: process.env.DB_USER || 'cinema',
  dbPassword: process.env.DB_PASSWORD || '',
  dbName: process.env.DB_NAME || 'cinema',
};

const log = (...a) => console.log(`[${config.serverName}] [db]`, ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Lỗi mà câu lệnh chắc chắn CHƯA được thực hiện → thử lại sau khi tìm lại bản chính
const NOT_EXECUTED = /ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|ENOTFOUND|EAI_AGAIN|timeout exceeded when trying to connect|Connection terminated due to connection timeout|the database system is (starting up|shutting down|in recovery)|cannot execute .* in a read-only transaction/;
const NOT_EXECUTED_CODES = new Set(['25006', '57P03']);
const notExecuted = (err) => NOT_EXECUTED_CODES.has(err.code) || NOT_EXECUTED.test(`${err.code || ''} ${err.message}`);
// Lỗi cho thấy kết nối tới bản chính có vấn đề (kể cả khi không thử lại được)
const lostPrimary = (err) => notExecuted(err) || /Connection terminated|Query read timeout|57P01|57P02|ECONNRESET|EPIPE|ETIMEDOUT/.test(`${err.code || ''} ${err.message}`);

/** Lỗi do hạ tầng dữ liệu đang chuyển đổi (không phải lỗi của đơn) – chờ rồi thử lại, không tính số lần */
const isDbOutage = (err) => err?.code === 'NO_PRIMARY' || lostPrimary(err);

const newPool = (opts) => {
  const p = new Pool({ max: 5, connectionTimeoutMillis: 3000,
    // Bị CẮT MẠNG (phân vùng) thì không có gói "từ chối" nào quay về: câu lệnh gửi qua kết nối cũ treo
    // mãi. Đo được ở D10: request treo tới 18 giây, Nginx trả 504. Đặt hạn 10 giây cho mỗi câu lệnh
    // + TCP keepalive để phát hiện kết nối chết → coi như mất bản chính, hỏi lại Patroni.
    query_timeout: 10000, keepAlive: true, keepAliveInitialDelayMillis: 5000, ...opts });
  p.on('error', (err) => log(err.message));
  return p;
};

// ---------------- Bản một máy ----------------
if (!config.patroniUrls.length) {
  const pool = newPool({ connectionString: config.databaseUrl });
  module.exports = {
    pool, readPool: pool, tx: (fn) => runTx(() => pool, fn),
    dbStatus: async () => null, closeDb: () => pool.end(), isDbOutage,
  };
  return;
}

// ---------------- Bản cụm (Patroni) ----------------
const creds = { user: config.dbUser, password: config.dbPassword, database: config.dbName };
let primary = null;           // { host, port, pool }
let replica = null;           // { host, port, pool } – bản phụ trên máy này
let lastCluster = null;       // kết quả GET /cluster gần nhất (cho trang Vận hành)
let resolving = null;

/**
 * Hỏi Patroni (ưu tiên máy này, rồi các máy khác) ai là bản chính, và XÁC NHẬN lại bằng GET /primary
 * trên chính nút đó (Patroni chỉ trả 200 khi nút đang chạy là bản chính VÀ giữ chìa khóa trên etcd).
 * Vì sao phải xác nhận: Patroni của một máy bị cô lập vẫn trả lời /cluster theo hiểu biết CŨ ("leader
 * là tôi") trong khi nó đã tự hạ xuống chỉ đọc. Đo ở D11: ngay lúc máy đó nối mạng lại, worker trên
 * máy đó đọc đơn từ bản cũ, thấy "không tồn tại", bỏ qua job → đơn kẹt PENDING. Lệnh SELECT trên bản
 * chỉ đọc không báo lỗi gì – chỉ trả về dữ liệu cũ – nên phải chặn từ bước chọn nút.
 */
async function fetchCluster() {
  let lastErr;
  const urls = [config.patroniSelf, ...config.patroniUrls].filter((u, i, a) => u && a.indexOf(u) === i);
  for (const url of urls) {
    try {
      const res = await fetch(`${url}/cluster`, { signal: AbortSignal.timeout(1500) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const cluster = await res.json();
      const leader = (cluster.members || []).find((m) => m.role === 'leader' && m.state === 'running');
      if (!leader) { lastErr = new Error(`${url}: không có leader`); continue; }
      const ok = await fetch(`${leader.api_url.replace(/\/patroni$/, '')}/primary`, { signal: AbortSignal.timeout(1500) })
        .then((r) => r.status === 200).catch(() => false);
      if (ok) return cluster;
      lastErr = new Error(`${url} báo leader ${leader.name} nhưng nút đó không xác nhận là bản chính`);
    } catch (err) { lastErr = err; }
  }
  throw new Error(`không xác định được bản chính: ${lastErr?.message}`);
}

/** Hỏi Patroni ai là bản chính; đổi pool nếu bản chính đã khác. Nhiều lời gọi cùng lúc dùng chung một lần hỏi. */
function resolvePrimary() {
  if (resolving) return resolving;
  resolving = (async () => {
    const cluster = await fetchCluster();
    lastCluster = { at: Date.now(), ...cluster };
    const leader = (cluster.members || []).find((m) => m.role === 'leader' && m.state === 'running');
    if (!leader) throw new Error('cụm PostgreSQL đang không có bản chính (đang bầu lại)');
    if (!primary || primary.host !== leader.host || primary.port !== leader.port) {
      const old = primary;
      primary = { host: leader.host, port: leader.port, name: leader.name, pool: newPool({ ...creds, host: leader.host, port: leader.port }) };
      log(`bản chính PostgreSQL: ${leader.name} (${leader.host}:${leader.port})${old ? ` – trước đó ${old.name}` : ''}`);
      if (old) old.pool.end().catch(() => {});
    }
    // Bản phụ trên máy này (nếu đang nhân bản bình thường, trễ < 1 MB) → dùng để đọc danh mục
    const mine = (cluster.members || []).find((m) => m.host === config.selfIp && m.role !== 'leader'
      && ['running', 'streaming'].includes(m.state) && (m.lag === undefined || Number(m.lag) < 1048576));
    if (mine && (!replica || replica.host !== mine.host)) {
      replica = { host: mine.host, port: mine.port, pool: newPool({ ...creds, host: mine.host, port: mine.port, max: 5 }) };
    } else if (!mine && replica) {
      replica.pool.end().catch(() => {});
      replica = null;
    }
    return primary;
  })().finally(() => { resolving = null; });
  return resolving;
}

// Mỗi lời gọi chờ bản chính TỔNG CỘNG tối đa 8 giây rồi báo lỗi (→ 503). Phải ngắn hơn hạn chờ của
// Nginx (30 giây): nếu Nginx hết hạn trước, nó coi server là hỏng; 3 lần như vậy là loại cả 3 server →
// 502 "no live upstreams" cho mọi request (đo ở D11 khi PostgreSQL đang bầu lại ~30 giây).
const WAIT_PRIMARY_MS = 8000;

/** Lấy pool bản chính; chưa biết / đang bầu lại thì chờ, nhưng không quá hạn chót */
async function primaryPool(deadline) {
  for (;;) {
    try {
      return (primary || await resolvePrimary()).pool;
    } catch (err) {
      if (Date.now() + 1000 > deadline) throw Object.assign(new Error(`Không tìm thấy bản chính PostgreSQL: ${err.message}`), { code: 'NO_PRIMARY' });
      await sleep(1000);
    }
  }
}

function onError(err) {
  if (lostPrimary(err)) {
    log(`mất bản chính (${err.code || ''} ${err.message}) → hỏi lại Patroni`);
    primary = null;
  }
}

const pool = {
  async query(...args) {
    const deadline = Date.now() + WAIT_PRIMARY_MS;
    for (let attempt = 0; ; attempt++) {
      const p = await primaryPool(deadline);
      try {
        return await p.query(...args);
      } catch (err) {
        onError(err);
        if (!notExecuted(err) || Date.now() + 1000 > deadline) throw err;
        await sleep(Math.min(500 * (attempt + 1), 1000));
      }
    }
  },
  async connect() {
    const deadline = Date.now() + WAIT_PRIMARY_MS;
    for (let attempt = 0; ; attempt++) {
      const p = await primaryPool(deadline);
      try {
        const client = await p.connect();
        client.on('error', onError);
        return client;
      } catch (err) {
        onError(err);
        if (!notExecuted(err) || Date.now() + 1000 > deadline) throw err;
        await sleep(Math.min(500 * (attempt + 1), 1000));
      }
    }
  },
  on() {},                                         // tương thích pg.Pool
  end: () => closeDb(),
};

// Đọc danh mục: bản phụ của máy này nếu có, lỗi thì quay về bản chính
const readPool = {
  async query(...args) {
    if (replica) {
      try { return await replica.pool.query(...args); } catch { /* rơi xuống bản chính */ }
    }
    return pool.query(...args);
  },
};

const timer = setInterval(() => resolvePrimary().catch(() => {}), 5000);
timer.unref();

async function dbStatus() {
  if (!lastCluster || Date.now() - lastCluster.at > 3000) await resolvePrimary().catch(() => {});
  return lastCluster && {
    primary: primary?.name || null,
    readsFrom: replica ? 'bản phụ trên máy này' : 'bản chính',
    members: (lastCluster.members || []).map((m) => ({ name: m.name, host: m.host, role: m.role, state: m.state, lag: m.lag, timeline: m.timeline })),
  };
}

async function closeDb() {
  clearInterval(timer);
  await Promise.allSettled([primary?.pool.end(), replica?.pool.end()]);
}

module.exports = { pool, readPool, tx: (fn) => runTx(() => pool, fn), dbStatus, closeDb, isDbOutage };

/** Chạy fn trong một transaction; tự ROLLBACK khi lỗi. */
async function runTx(getPool, fn) {
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}
