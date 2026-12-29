// Starts the packaged app and scans a small folder with it. Catches faults that only show after
// packaging, such as a missing file or a scan thread that cannot start from the archive.
// Usage: node tests/packaged.js PATH_TO_EXECUTABLE [extra app arguments]
const { spawn } = require('child_process');
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const PORT = 9333;
const [exe, ...extra] = process.argv.slice(2);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function findPage() {
  for (let i = 0; i < 120; i++) {
    try {
      const pages = await (await fetch(`http://127.0.0.1:${PORT}/json`)).json();
      const page = pages.find((p) => p.type === 'page' && p.url.endsWith('index.html'));
      if (page) return page.webSocketDebuggerUrl;
    } catch { /* not listening yet */ }
    await wait(500);
  }
  throw new Error('the window never opened');
}

async function main() {
  const contents = process.platform === 'darwin' ? path.join(path.dirname(exe), '..', 'Resources') : path.join(path.dirname(exe), 'resources');
  assert.ok(fs.readdirSync(path.join(contents, 'bin')).some((f) => f.startsWith('sheepscan')), 'the native scanner is included');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sheepdisk-'));
  const target = path.join(dir, 'tree');
  fs.mkdirSync(path.join(target, 'sub'), { recursive: true });
  fs.writeFileSync(path.join(target, 'sub', 'a.bin'), Buffer.alloc(1024 * 1024, 1));
  const app = spawn(exe, [`--remote-debugging-port=${PORT}`, `--user-data-dir=${path.join(dir, 'profile')}`, ...extra], { stdio: ['ignore', 'inherit', 'pipe'] });
  let errors = '';
  app.stderr.on('data', (d) => { errors += d; process.stderr.write(d); });
  try {
    const socket = new WebSocket(await findPage());
    await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
    const answer = new Promise((resolve) => { socket.onmessage = (e) => resolve(JSON.parse(e.data)); });
    const expression = `disk.scan(${JSON.stringify(target)}).then((r) => ({ files: r.view.files, name: r.view.rows[0].name }))`;
    socket.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true } }));
    const reply = await Promise.race([answer, wait(30000).then(() => { throw new Error('the scan never finished'); })]);
    assert.deepEqual(reply.result.result.value, { files: 1, name: 'sub' }, JSON.stringify(reply));
    assert.ok(!errors.includes('native scan failed'), 'the native scanner works');
    console.log('PACKAGED APP PASSED');
  } finally {
    app.kill();
  }
}

main().then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
