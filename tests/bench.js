// Compares the native scanner with the JavaScript one on a real folder.
// Usage: node tests/bench.js FOLDER [threads,threads,...]
const { execFileSync } = require('child_process');
const os = require('os');
const { scanInJs } = require('../src/scanner');
const native = require('../src/native-scan');

const root = process.argv[2];
const counts = (process.argv[3] || '').split(',').filter(Boolean).map(Number);
const options = { small: 65536, skip: [], devices: [] };

async function time(label, start) {
  const t = performance.now();
  const { tree } = await start().done;
  const s = (performance.now() - t) / 1000;
  console.log(`${label.padEnd(12)} ${s.toFixed(2).padStart(7)} s  ${tree.files} files  ${tree.size} bytes`);
  return s;
}

/** Forgets what the system remembers about the disk, as after a restart. Only macOS can do it here. */
const forget = () => { if (process.env.CI && process.platform === 'darwin') execFileSync('sudo', ['purge']); };

async function main() {
  console.log(`${os.cpus().length} cores, ${root}`);
  if (process.platform === 'darwin') {
    forget();
    await time('js cold', () => scanInJs(root));
    for (const threads of counts) {
      forget();
      await time(`cold x${threads}`, () => native.scan(root, { ...options, threads }));
    }
  }
  // Windows cannot forget, so only the first scan after a start is cold.
  if (process.env.JS_FIRST) await time('js first', () => scanInJs(root));
  await time('warm up', () => native.scan(root, options));
  const js = [];
  const fast = [];
  for (let i = 0; i < 2; i++) {
    js.push(await time('js', () => scanInJs(root)));
    fast.push(await time('native', () => native.scan(root, options)));
  }
  for (const threads of counts) await time(`native x${threads}`, () => native.scan(root, { ...options, threads }));
  console.log(`native is ${(Math.min(...js) / Math.min(...fast)).toFixed(1)} times as fast`);
}

main();
