// Measures how long it takes to delete many small files for good.
// Usage: node tests/delete-speed.js [how many files]
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const count = Number(process.argv[2]) || 20000;
if (process.argv[3]) {
  // One measurement in its own process, because the number of threads is fixed at the start.
  const [dir, atOnce] = process.argv.slice(3);
  const { remove } = require('../src/remover');
  remove(dir, { permanent: true, check: () => null, atOnce: Number(atOnce) }).then((p) => { if (p.length) { console.error(p.slice(0, 5)); process.exit(1); } });
} else {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'sheepdisk-delete-'));
  const data = Buffer.alloc(6000, 'SheepDisk');
  const fill = (dir) => {
    for (let i = 0; i < count; i += 12) {
      const d = path.join(dir, `p${i % 97}`, `m${i}`);
      fs.mkdirSync(d, { recursive: true });
      for (let j = i; j < i + 12 && j < count; j++) fs.writeFileSync(path.join(d, `${j}.py`), data);
    }
  };
  const time = (label, cmd, args, env = {}) => {
    const dir = path.join(base, 'files');
    fill(dir);
    const t = performance.now();
    execFileSync(cmd, args(dir).map(String), { stdio: ['ignore', 'pipe', 'inherit'], env: { ...process.env, ...env } });
    const s = (performance.now() - t) / 1000;
    console.log(`${label.padEnd(24)} ${s.toFixed(2).padStart(7)} s ${Math.round(count / s)} files/s, gone: ${!fs.existsSync(dir)}`);
  };
  const ours = (atOnce, threads) => time(`${atOnce} at once, ${threads} threads`, process.execPath, (dir) => [__filename, count, dir, atOnce], { UV_THREADPOOL_SIZE: threads });
  ours(0, 4);
  ours(8, 4);
  const { program } = require('../src/native-scan');
  for (const n of [1, 2, 4, 8, 16, 32]) time(`native, ${n} threads`, program, (dir) => ['--erase', dir, n]);
  if (process.platform === 'win32') time('rmdir /s /q', 'cmd.exe', (dir) => ['/c', 'rmdir', '/s', '/q', dir]);
  else time('rm -rf', 'rm', (dir) => ['-rf', dir]);
  fs.rmSync(base, { recursive: true, force: true });
}
