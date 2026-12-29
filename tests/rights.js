// Compares a scan with and without administrator rights on a whole disk.
// Usage: node tests/rights.js   (Windows as administrator, or macOS with sudo)
const { execFileSync } = require('child_process');
const native = require('../src/native-scan');

const mac = process.platform === 'darwin';
const root = mac ? '/' : 'C:\\';
const skip = mac ? ['/System/Volumes', '/Volumes', '/dev'] : [];
const base = [root, '--small', '65536', '--threads', '8', ...skip.flatMap((p) => ['--skip', p])];

function time(label, cmd, args) {
  if (mac) execFileSync('sudo', ['purge']);
  const t = performance.now();
  const out = execFileSync(cmd, args, { maxBuffer: 2 ** 31, stdio: ['ignore', 'pipe', 'inherit'] });
  console.log(`${label.padEnd(16)} ${((performance.now() - t) / 1000).toFixed(2).padStart(7)} s, ${out.length} bytes of output`);
}

for (let i = 0; i < 2; i++) {
  if (mac) {
    time('normal', native.program, base);
    time('administrator', 'sudo', [native.program, ...base]);
  } else {
    time('file table', native.program, [...base, '--method', 'table']);
    time('folders', native.program, [...base, '--method', 'folders']);
  }
}

// The way the app does it on a Mac, with sudo in place of the password question.
if (mac) {
  const { execFile } = require('child_process');
  const start = (args, answer) => execFile('sudo', [native.program, ...args], answer);
  native.scanAsAdmin('/', { small: 65536, skip, start }).done.then(async (r) => {
    console.log(`through the app: ${r.tree.files} files, ${r.denied} folders unreadable`);
    const { Tree } = require('../src/tree');
    const { space } = require('../src/drives');
    const s = await space('/');
    const tree = new Tree(r.tree);
    console.log(`used ${s.total - s.free}, seen ${r.tree.size}`);
    if (s.total - s.free > r.tree.size) tree.addUnseen(s.total - s.free - r.tree.size);
    const helpers = await require('../src/mac-storage').helperVolumes();
    for (const g of require('../src/system-data').breakdown(tree.root, helpers)) console.log(g.key.padEnd(14), (g.size / 1e9).toFixed(2), 'GB', g.parts.length);
  });
}
