// LẦN THEO MỘT ĐƠN QUA MỌI THÀNH PHẦN (giai đoạn 4, hạng mục 7 – correlation ID).
//
//   node scripts/trace.mjs <request-id | mã đơn (booking id)>      [--since 2h]
//
// Nginx sinh X-Request-Id cho mỗi request; Booking ghi nó vào log + đơn + tin RabbitMQ; Worker ghi lại
// cùng ID. Script gom log của MỌI container Booking/Worker/Listener (bản cụm hoặc bản một máy), lọc
// theo ID, sắp theo thời gian – thấy cả hành trình của đơn qua nhiều tiến trình trên nhiều máy.
// Nếu đưa mã đơn, script tự tìm request ID của đơn trong log rồi lọc theo cả hai.
// Trace chi tiết (thời gian từng lệnh Redis/SQL/RabbitMQ): Jaeger http://localhost:16686 (bản cụm).
import { execFileSync, spawnSync } from 'node:child_process';

const args = process.argv.slice(2);
const id = args.find((a) => !a.startsWith('--'));
const since = args.includes('--since') ? args[args.indexOf('--since') + 1] : '6h';
if (!id) { console.log('Dùng: node scripts/trace.mjs <request-id | mã đơn> [--since 2h]'); process.exit(1); }

const sh = (...a) => execFileSync('docker', a, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 256 * 1024 * 1024 });
const containers = sh('ps', '--format', '{{.Names}}').split('\n')
  .filter((n) => /^(cds-may\d-(booking|worker|listener)|booking-\d|payment-worker-\d|expiry-listener-\d)$/.test(n));

// docker logs đưa log ứng dụng ra cả stdout lẫn stderr → lấy cả hai
const logs = containers.map((c) => {
  const r = spawnSync('docker', ['logs', '--timestamps', '--since', since, c], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  return { c, lines: `${r.stdout || ''}\n${r.stderr || ''}`.split('\n') };
});

// Mã đơn → tìm request ID của đơn trong log của Booking ("rid=<id> đơn <mã đơn> …")
const ids = new Set([id]);
for (const { lines } of logs) {
  for (const line of lines) {
    if (!line.includes(id)) continue;
    const m = /rid=([0-9a-f-]{16,})/.exec(line);
    if (m && m[1] !== '-') ids.add(m[1]);
    const b = /đơn ([0-9a-f-]{36})/.exec(line) || /booking ([0-9a-f-]{36})/.exec(line);
    if (b) ids.add(b[1]);
  }
}

const hits = [];
for (const { c, lines } of logs) {
  for (const line of lines) {
    if (![...ids].some((x) => line.includes(x))) continue;
    const ts = line.slice(0, 30);
    hits.push({ ts, c, text: line.slice(31).replace(/^\d{4}-\d\d-\d\dT[\d:.]+Z /, '') });
  }
}
hits.sort((a, b) => a.ts.localeCompare(b.ts));
console.log(`ID: ${[...ids].join(', ')}  –  ${hits.length} dòng log từ ${new Set(hits.map((h) => h.c)).size} container\n`);
for (const h of hits) console.log(`${h.ts.slice(11, 23)}  ${h.c.padEnd(18)}  ${h.text}`);
const rid = [...ids].find((x) => x !== id) || id;
console.log(`\nTrace trên Jaeger (bản cụm): http://localhost:16686/search?service=booking&tags=${encodeURIComponent(JSON.stringify({ 'cinema.request_id': rid }))}`);
