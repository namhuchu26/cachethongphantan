// Chạy một lệnh trong CI; nếu hỏng thì ghi ~3.000 ký tự cuối của log thành "annotation" GitHub (::error::),
// xem được ở trang tổng quan của lần chạy mà không cần mở log.
//   node scripts/ci-step.mjs "<tiêu đề>" <lệnh> [tham số…]
import { spawn } from 'node:child_process';

const [title, cmd, ...args] = process.argv.slice(2);
let tail = '';
const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], shell: process.platform === 'win32' });
const tee = (out) => (chunk) => { out.write(chunk); tail = (tail + chunk).slice(-3000); };
child.stdout.on('data', tee(process.stdout));
child.stderr.on('data', tee(process.stderr));
child.on('close', (code) => {
  if (code !== 0 && process.env.GITHUB_ACTIONS) {
    const text = tail.replace(/\x1b\[[0-9;]*m/g, '').replace(/%/g, '%25').replace(/\r/g, '').replace(/\n/g, '%0A');
    console.log(`::error title=${title} hỏng::${text}`);
  }
  process.exit(code ?? 1);
});
