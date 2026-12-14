// Chạy lần lượt mọi kịch bản demo chịu lỗi (cần Docker và hệ thống đang chạy).
//   node scenarios/run-all.mjs        (hoặc npm run scenarios)
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const dir = path.dirname(fileURLToPath(import.meta.url));
// D10, D11 chỉ chạy trên bản cụm (tự bỏ qua ở bản một máy)
for (const f of ['d07-redis-failover.mjs', 'd08-rabbitmq-node.mjs', 'd10-mat-mang.mjs', 'd11-postgres-failover.mjs', 'd16-fencing.mjs', 'd17-listener-leader.mjs', 'd18-worker-crash.mjs']) {
  console.log(`\n================ ${f} ================`);
  execFileSync(process.execPath, [path.join(dir, f)], { stdio: 'inherit' });
}
console.log('\nTất cả kịch bản đạt.');
