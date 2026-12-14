// Điều khiển CỤM GIẢ LẬP 3 MÁY (giai đoạn 4). Chạy từ thư mục cinema-booking:
//
//   node cluster/cum.mjs up              dựng phần ngoài cụm + 3 máy (build image một lần)
//   node cluster/cum.mjs status          trạng thái container từng máy
//   node cluster/cum.mjs may-chet 2      "tắt hẳn" máy 2 (dừng mọi container của máy 2)
//   node cluster/cum.mjs may-song 2      bật lại máy 2
//   node cluster/cum.mjs mat-mang 2      CẮT MẠNG máy 2 (giống tailscale down): máy vẫn chạy nhưng
//                                        không liên lạc được với 2 máy kia → phân vùng mạng thật
//   node cluster/cum.mjs noi-mang 2      nối mạng lại cho máy 2
//   node cluster/cum.mjs stop            dừng cả cụm (giữ dữ liệu)
//   node cluster/cum.mjs down            gỡ container cả cụm (giữ dữ liệu trong volume)
//
// Lên 3 máy thật (giai đoạn 5): mỗi máy chạy
//   docker compose -p cds-mayN --env-file ../.env --env-file mayN.env -f compose.cluster.yml up -d
// và "cắt mạng" thật bằng tailscale down.
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import path from 'node:path';

const dir = path.dirname(fileURLToPath(import.meta.url));
const NET = 'cds-cluster';
const envOf = (n) => Object.fromEntries(fs.readFileSync(path.join(dir, `may${n}.env`), 'utf8')
  .split('\n').filter((l) => /^\w+=/.test(l)).map((l) => l.trim().split('=')));

function run(args, opts = {}) {
  console.log(`> docker ${args.join(' ')}`);
  return execFileSync('docker', args, { cwd: dir, stdio: opts.quiet ? 'pipe' : 'inherit', encoding: 'utf8' });
}
const compose = (n, ...args) => run(['compose', '-p', `cds-may${n}`, '--env-file', '../.env', '--env-file', `may${n}.env`, '-f', 'compose.cluster.yml', ...args]);
const ngoai = (...args) => run(['compose', '-p', 'cds-ngoai', '--env-file', '../.env', '-f', 'compose.ngoai.yml', ...args]);
const machines = (arg) => (arg ? [Number(arg)] : [1, 2, 3]);

const [cmd, arg] = process.argv.slice(2);
switch (cmd) {
  case 'up':
    ngoai('up', '-d', '--build', '--wait');
    compose(1, 'build');                      // 3 máy dùng chung image → build một lần
    for (const n of machines(arg)) compose(n, 'up', '-d', '--no-build');
    console.log('\nCụm đang khởi động (Patroni bầu bản chính, RabbitMQ ghép cụm… ~1–2 phút).');
    console.log('Web: http://localhost:8081 (máy 1), :8082 (máy 2), :8083 (máy 3)');
    break;
  case 'status':
    run(['ps', '-a', '--filter', 'name=cds-may', '--filter', 'name=cds-ngoai', '--format', 'table {{.Names}}\t{{.Status}}']);
    break;
  case 'may-chet':
    compose(arg, 'stop');
    break;
  case 'may-song':
    compose(arg, 'start');
    break;
  case 'mat-mang':
    run(['network', 'disconnect', NET, `cds-may${arg}`]);
    console.log(`Máy ${arg} đã bị cắt khỏi mạng cụm (vẫn chạy, nhưng không gọi được 2 máy kia).`);
    break;
  case 'noi-mang': {
    const env = envOf(arg);
    run(['network', 'connect', '--ip', env.SELF_IP, NET, `cds-may${arg}`]);
    console.log(`Máy ${arg} đã nối lại vào mạng cụm (${env.SELF_IP}).`);
    break;
  }
  case 'stop':
    for (const n of machines(arg)) compose(n, 'stop');
    if (!arg) ngoai('stop');
    break;
  case 'down':
    for (const n of machines(arg)) compose(n, 'down');
    if (!arg) ngoai('down');
    break;
  default:
    console.log(fs.readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').filter((l) => l.startsWith('//')).join('\n'));
}
