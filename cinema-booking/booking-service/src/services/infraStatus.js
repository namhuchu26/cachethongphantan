// Trạng thái hạ tầng cho trang Vận hành (giai đoạn 3): Redis master hiện tại (hỏi Sentinel) và
// cụm RabbitMQ (nút nào sống, leader + bản sao của quorum queue – qua Management API).
// Chỉ đọc; lỗi ở đâu thì phần đó trả null, không làm hỏng cả trang.
const Redis = require('ioredis');
const config = require('../config');
const { parseSentinels } = require('../infra/redisOptions');

const sentinelClients = parseSentinels(config.redisSentinels).map(({ host, port }) => ({
  host,
  client: new Redis({
    host, port, lazyConnect: true, enableOfflineQueue: false, maxRetriesPerRequest: 0,
    connectTimeout: 1000, retryStrategy: () => 2000,
  }),
}));
sentinelClients.forEach(({ client }) => client.on('error', () => {}));

const nameOf = (ip) => config.infraNames[ip] || ip;
const withTimeout = (p, ms) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), ms))]);
const pairs = (arr) => Object.fromEntries(arr.reduce((o, v, i) => (i % 2 ? o : [...o, [v, arr[i + 1]]]), []));

async function redisStatus() {
  if (!sentinelClients.length) return null;
  const sentinels = await Promise.all(sentinelClients.map(async ({ host, client }) => {
    try {
      if (client.status === 'wait') await client.connect().catch(() => {});
      await withTimeout(client.ping(), 800);
      return { host: nameOf(host), alive: true, client };
    } catch { return { host: nameOf(host), alive: false }; }
  }));
  const first = sentinels.find((s) => s.alive);
  if (!first) return { master: null, sentinels: sentinels.map(({ host, alive }) => ({ host, alive })), nodes: [] };
  const [masterHost] = await withTimeout(first.client.call('SENTINEL', 'get-master-addr-by-name', config.redisMasterName), 800);
  const replicas = (await withTimeout(first.client.call('SENTINEL', 'replicas', config.redisMasterName), 800)).map(pairs);
  const master = pairs(await withTimeout(first.client.call('SENTINEL', 'master', config.redisMasterName), 800));
  const down = (flags) => /s_down|o_down|disconnected/.test(flags);
  return {
    master: nameOf(masterHost),
    epoch: Number(master['config-epoch'] || 0),     // tăng 1 mỗi lần failover
    sentinels: sentinels.map(({ host, alive }) => ({ host, alive })),
    nodes: [
      { host: nameOf(masterHost), role: 'master', alive: !down(master.flags || '') },
      ...replicas.map((r) => ({ host: nameOf(r.ip), role: 'replica', alive: !down(r.flags), link: r['master-link-status'] })),
    ].sort((a, b) => String(a.host).localeCompare(String(b.host))),
  };
}

// Hỏi Management API: ưu tiên nút trả lời được lần trước; nút vừa lỗi thì xếp cuối trong 10 giây,
// để một nút chết không làm mỗi lần hỏi phải chờ hết thời gian chờ.
const mgmtHosts = config.amqpUrls.map((url) => url.replace(/^amqps?:\/\/[^@]*@/, '').replace(/[:/].*$/, ''));
let preferred = 0;
const failedAt = new Map();
const recentlyFailed = (i) => Date.now() - (failedAt.get(i) || 0) < 10000;
async function mgmt(path) {
  const auth = `Basic ${Buffer.from(`${config.rabbitMgmtUser}:${config.rabbitMgmtPassword}`).toString('base64')}`;
  const order = mgmtHosts.map((_, i) => (preferred + i) % mgmtHosts.length)
    .sort((a, b) => recentlyFailed(a) - recentlyFailed(b));
  let lastErr;
  for (const i of order) {
    try {
      const res = await fetch(`http://${mgmtHosts[i]}:15672/api${path}`, { headers: { Authorization: auth }, signal: AbortSignal.timeout(1200) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      preferred = i;
      return await res.json();
    } catch (err) { lastErr = err; failedAt.set(i, Date.now()); }
  }
  throw lastErr;
}

const short = (node) => String(node || '').replace(/^rabbit@/, '');

async function rabbitStatus() {
  try {
    const [nodes, q] = await Promise.all([mgmt('/nodes'), mgmt('/queues/%2F/payments').catch(() => null)]);
    return {
      nodes: nodes.map((n) => ({ name: short(n.name), running: n.running, partitions: (n.partitions || []).map(short) }))
        .sort((a, b) => a.name.localeCompare(b.name)),
      payments: q ? {
        type: q.type, leader: short(q.leader), members: (q.members || []).map(short),
        online: (q.online || []).map(short), messages: q.messages,
      } : null,
    };
  } catch {
    return null;
  }
}

// Nhiều trang Vận hành cùng mở, mỗi trang hỏi mỗi giây → giữ kết quả 1 giây
let cache = { at: 0, value: null, pending: null };
async function infraStatus() {
  if (Date.now() - cache.at < 1000 && cache.value) return cache.value;
  if (!cache.pending) {
    cache.pending = Promise.all([redisStatus().catch(() => null), rabbitStatus()])
      .then(([redis, rabbitmq]) => { cache = { at: Date.now(), value: { redis, rabbitmq }, pending: null }; return cache.value; })
      .finally(() => { cache.pending = null; });
  }
  return cache.pending;
}

module.exports = { infraStatus };
