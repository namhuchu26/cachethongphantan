// Chạy lần lượt mọi kịch bản demo chịu lỗi (cần Docker và hệ thống đang chạy).
//   node scenarios/run-all.mjs        (hoặc npm run scenarios)
// Trên GitHub Actions: kịch bản hỏng thì đoạn cuối log được ghi thành "annotation" (::error::),
// xem được ngay ở trang tổng quan của lần chạy mà không phải mở log.
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const dir = path.dirname(fileURLToPath(import.meta.url));

function run(file) {
  return new Promise((resolve) => {
    let tail = '';
    const child = spawn(process.execPath, [path.join(dir, file)], { stdio: ['ignore', 'pipe', 'pipe'] });
    const tee = (out) => (chunk) => { out.write(chunk); tail = (tail + chunk).slice(-3500); };
    child.stdout.on('data', tee(process.stdout));
    child.stderr.on('data', tee(process.stderr));
    child.on('close', (code) => resolve({ code, tail }));
  });
}

// D10, D11 chỉ chạy trên bản cụm (tự bỏ qua ở bản một máy)
for (const f of ['d07-redis-failover.mjs', 'd08-rabbitmq-node.mjs', 'd10-mat-mang.mjs', 'd11-postgres-failover.mjs', 'd16-fencing.mjs', 'd17-listener-leader.mjs', 'd18-worker-crash.mjs']) {
  console.log(`\n================ ${f} ================`);
  const { code, tail } = await run(f);
  if (code !== 0) {
    if (process.env.GITHUB_ACTIONS) {
      const text = tail.replace(/%/g, '%25').replace(/\r/g, '').replace(/\n/g, '%0A');
      console.log(`::error title=Kịch bản ${f} hỏng::${text}`);
    }
    process.exit(1);
  }
}
console.log('\nTất cả kịch bản đạt.');
