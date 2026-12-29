const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { scan, scanInJs } = require('../src/scanner');
const native = require('../src/native-scan');
const { Tree, detach, replace, fullPath } = require('../src/tree');
const { makeGuard } = require('../src/guard');
const { remove, isGone } = require('../src/remover');

const KB = 1024;
const win = process.platform === 'win32';
const make = (p, kb) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, Buffer.alloc(kb * KB, 1)); };
const run = async (p) => (await scan(p).done).tree;
const find = (n, name) => n.children.find((c) => c.name === name);
const erase = (p) => remove(p, { permanent: true, check: () => null });

function sample(t) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'sheepdisk-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const root = path.join(dir, 'tree');
  make(path.join(root, 'big', 'a.bin'), 1024);
  make(path.join(root, 'big', 'deep', 'b.bin'), 512);
  make(path.join(root, 'small', '1.txt'), 4);
  make(path.join(root, 'small', '2.txt'), 4);
  make(path.join(root, 'keep.bin'), 256);
  fs.mkdirSync(path.join(root, 'empty'));
  make(path.join(dir, 'outside', 'precious.bin'), 2048);
  fs.symlinkSync(path.join(dir, 'outside'), path.join(root, 'big', 'link'), 'junction');
  return { dir, root };
}

test('scan adds up sizes and does not follow links', async (t) => {
  const { root } = sample(t);
  const r = await run(root);
  assert.equal(r.size, (1024 + 512 + 8 + 256) * KB);
  assert.equal(r.files, 5);
  assert.equal(r.children[0].name, 'big');
  assert.equal(find(find(r, 'big'), 'link'), undefined);
  assert.deepEqual([find(r, 'small').children[0].kind, find(r, 'small').children[0].files], ['small', 2]);
  assert.equal(fullPath(find(find(r, 'big'), 'a.bin')), path.join(root, 'big', 'a.bin'));
});

test('scan matches a simple walk of a real folder', async () => {
  const root = path.join(__dirname, '..', 'node_modules');
  let files = 0;
  (function walk(d) {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (e.isDirectory()) walk(path.join(d, e.name)); else if (!e.isSymbolicLink()) files++;
    }
  })(root);
  assert.equal((await run(root)).files, files);
});

test('a file with several names is counted once', async (t) => {
  const { root } = sample(t);
  fs.mkdirSync(path.join(root, 'twin'));
  fs.linkSync(path.join(root, 'big', 'a.bin'), path.join(root, 'twin', 'a.bin'));
  fs.linkSync(path.join(root, 'small', '1.txt'), path.join(root, 'twin', '1.txt'));
  const r = await run(root);
  assert.equal(r.size, (1024 + 512 + 8 + 256) * KB);
  assert.equal(r.files, 7);
});

/** Everything the app shows about a tree, in an order that does not depend on the scanner. */
function flat(n, at = '') {
  const own = `${at}/${n.name} ${n.kind} ${n.size} ${n.files} ${!!n.denied}`;
  return [own, ...(n.children || []).flatMap((c) => flat(c, `${at}/${n.name}`))].sort();
}

test('the native scanner gives the same tree as the JavaScript one', { skip: !native.program && !process.env.CI }, async (t) => {
  const { root } = sample(t);
  make(path.join(root, '名字 \u{1F411}', '檔案.bin'), 100);
  const options = { small: 64 * KB, skip: [], devices: [] };
  for (const dir of [root, path.join(__dirname, '..', 'node_modules')]) {
    const [a, b] = [await native.scan(dir, options).done, await scanInJs(dir).done];
    assert.deepEqual(flat(a.tree), flat(b.tree));
    assert.equal(a.denied, b.denied);
    for (const c of a.tree.children) assert.equal(c.parent, a.tree);
  }
});

test('the native scanner counts a file with several names once', { skip: !native.program }, async (t) => {
  const { root } = sample(t);
  for (const dir of ['x', 'y']) {
    fs.mkdirSync(path.join(root, dir));
    fs.linkSync(path.join(root, 'big', 'a.bin'), path.join(root, dir, 'a.bin'));
  }
  const a = (await native.scan(root, { small: 64 * KB, skip: [path.join(root, 'small')], devices: [] }).done).tree;
  assert.deepEqual([a.size, a.files], [(1024 + 512 + 256) * KB, 5]);
});

test('scan can be cancelled, and reports unreadable folders', async (t) => {
  const { root } = sample(t);
  const s = scan(root);
  s.cancel();
  assert.equal(await s.done, null);
  assert.equal((await scan(path.join(root, 'keep.bin')).done).denied, 1);
});

test('tree totals follow deletions and rescans', async (t) => {
  const { root } = sample(t);
  const r = await run(root);
  const before = r.size;
  detach(find(find(r, 'big'), 'deep'));
  assert.equal(r.size, before - 512 * KB);
  replace(find(r, 'big'), await run(path.join(root, 'big')));
  assert.deepEqual([r.size, r.files], [before, 5]);
});

test('view gives slices, rows and the place inside each parent', async (t) => {
  const { root } = sample(t);
  const tree = new Tree(await run(root));
  const top = tree.view(tree.root);
  assert.equal(top.slices.reduce((s, c) => s + c.size, 0), top.size);
  const keep = tree.root.children.find((c) => c.name === 'keep.bin');
  const v = tree.view(find(tree.root, 'big'));
  assert.equal(v.trail.length, 2);
  assert.equal(v.trail[0].from, 0);
  assert.ok(Math.abs(v.trail[0].to - 1536 / 1800) < 1e-9);
  const id = tree.id(keep);
  detach(keep);
  assert.equal(tree.get(id), null, 'removed items can no longer be addressed');
});

test('permanent delete handles read-only files and leaves link targets alone', async (t) => {
  const { dir, root } = sample(t);
  fs.chmodSync(path.join(root, 'big', 'a.bin'), 0o444);
  assert.deepEqual(await erase(path.join(root, 'big')), []);
  assert.ok(await isGone(path.join(root, 'big')));
  assert.ok(fs.existsSync(path.join(dir, 'outside', 'precious.bin')));
});

test('a failed delete leaves file permissions alone', { skip: win || process.getuid() === 0 }, async (t) => {
  const { root } = sample(t);
  const dir = path.join(root, 'small');
  const file = path.join(dir, '1.txt');
  fs.chmodSync(file, 0o600);
  // A folder locked in Finder refuses with EPERM, a read-only one with EACCES.
  const lock = (on) => (process.platform === 'darwin'
    ? require('child_process').execFileSync('chflags', [on ? 'uchg' : 'nouchg', dir])
    : fs.chmodSync(dir, on ? 0o555 : 0o755));
  lock(true);
  const problems = await erase(dir);
  lock(false);
  assert.equal(problems.length, 2);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
});

test('blocked paths are never passed on to be deleted', async (t) => {
  const { root } = sample(t);
  let called = false;
  const opts = { check: () => 'guardSystem', trash: async () => { called = true; } };
  assert.equal((await remove(root, { ...opts, permanent: false })).length, 1);
  assert.equal((await remove(root, { ...opts, permanent: true })).length, 1);
  assert.ok(!called && fs.existsSync(path.join(root, 'keep.bin')));
});

test('very long paths can be scanned and deleted', async (t) => {
  const { root } = sample(t);
  const top = path.join(root, 'long');
  make(path.join(top, ...Array(8).fill('x'.repeat(60)), 'f.bin'), 100);
  assert.equal((await run(top)).files, 1);
  assert.deepEqual(await erase(top), []);
  assert.ok(await isGone(top));
});

test('a name ending in a dot never hits its neighbour', { skip: !win }, async (t) => {
  const { root } = sample(t);
  const dot = path.join(root, 'dot');
  fs.mkdirSync(dot);
  fs.mkdirSync(`\\\\?\\${dot}.`);
  assert.equal((await remove(`${dot}.`, { permanent: false, check: () => null, trash: async () => assert.fail() })).length, 1);
  await erase(`${dot}.`);
  assert.ok(fs.existsSync(dot), 'neighbour survives');
  if (fs.readdirSync(root).includes('dot.')) fs.rmdirSync(`\\\\?\\${dot}.`);
});

test('Windows rules', () => {
  const env = { SystemRoot: 'C:\\Windows', ProgramFiles: 'C:\\Program Files', ProgramData: 'C:\\ProgramData' };
  const links = { 'D:\\win': 'C:\\Windows\\System32' };
  const check = makeGuard({ platform: 'win32', home: 'C:\\Users\\me', env, personal: ['D:\\My\\Documents', null], exe: 'D:\\App\\SheepDisk.exe', realpath: (p) => links[p] || p });
  for (const p of ['C:\\', 'C:\\Windows', 'c:\\WINDOWS\\System32', 'C:\\Users', 'C:\\Users\\me', 'C:\\Users\\other', 'C:\\Users\\me\\AppData',
    'C:\\Program Files', 'C:\\Program Files\\Common Files\\x', 'C:\\ProgramData\\Microsoft', 'C:\\Users\\other\\Documents', 'C:\\Users\\other\\AppData\\Local',
    'D:\\My', 'D:\\My\\Documents', 'C:\\pagefile.sys', 'E:\\$RECYCLE.BIN\\x', 'D:\\App', 'D:\\win', 'relative', 'C:\\Users\\me\\..\\..\\Windows']) assert.ok(check(p), p);
  for (const p of ['C:\\Windows.old', 'C:\\Users\\me\\Downloads\\a.zip', 'C:\\Users\\me\\AppData\\Local\\Temp', 'D:\\Games', 'C:\\Program Files\\Old', 'C:\\Users\\other\\Documents\\x', 'D:\\My\\Documents\\x']) assert.equal(check(p), null, p);
});

test('macOS rules', () => {
  const check = makeGuard({ platform: 'darwin', home: '/Users/me', env: {}, exe: '/Applications/SheepDisk.app/Contents/MacOS/SheepDisk', realpath: (p) => p });
  for (const p of ['/', '/System/Library', '/usr/bin', '/Users', '/Users/me', '/Users/me/Library', '/Applications', '/Applications/SheepDisk.app',
    '/Users/me/Library/Keychains', '/Users/me/Library/Keychains/login.keychain-db', '/Users/you/Documents', '/Library/Keychains/System.keychain',
    '/Users/me/Library/Mobile Documents/com~apple~CloudDocs',
    '/Volumes/USB', '/System/Volumes/Data/Users/me', '/private/var']) assert.ok(check(p), p);
  for (const p of ['/Users/me/Downloads/a.dmg', '/Users/me/Library/Caches', '/Users/me/Library/Mobile Documents/com~apple~CloudDocs/x', '/Applications/Old.app', '/Volumes/USB/x', '/System/Volumes/Data/Users/me/x']) assert.equal(check(p), null, p);
});

test('every language has every text, with the same values in it', () => {
  const { NAMES, match, load } = require('../src/i18n');
  const { makeT } = require('../src/ui/text');
  const files = fs.readdirSync(path.join(__dirname, '../src/locales')).map((f) => f.replace('.json', ''));
  assert.deepEqual(files.sort(), Object.keys(NAMES).sort());
  const names = (s) => [...new Set([...s.matchAll(/\{(\w+)/g)].map((m) => m[1]))].filter((n) => n !== 'bin').sort();
  const en = load('en');
  for (const l of files) {
    const texts = load(l);
    assert.deepEqual(Object.keys(texts), Object.keys(en), l);
    for (const [key, s] of Object.entries(texts)) {
      assert.ok(s, `${l} ${key}`);
      assert.deepEqual(names(s), names(en[key]), `${l} ${key}`);
      assert.doesNotMatch(makeT(texts, l)(key, { n: 2, free: 'x', total: 'x', root: 'x', path: 'x', size: 'x', reason: 'x', date: 'x' }), /[{}|]|undefined/, `${l} ${key}`);
    }
  }
  assert.equal(makeT(en, 'en')('files', { n: 1 }), '1 file');
  assert.equal(makeT(en, 'en')('files', { n: 1234 }), '1,234 files');
  for (const [wanted, l] of [[['zh-Hant-TW'], 'zh-TW'], [['zh-HK'], 'zh-TW'], [['zh-Hans-HK'], 'zh-CN'], [['zh_CN'], 'zh-CN'], [['pt-BR'], 'pt'], [['xx', 'ja-JP'], 'ja'], [[], 'en'], [['ko-KR'], 'en']]) assert.equal(match(wanted), l, wanted.join());
});

test('the administrator scanner sends its result over its own connection', { skip: process.platform === 'win32' || !native.program }, async () => {
  const { execFile, execFileSync } = require('child_process');
  const skip = fs.readdirSync('/').filter((n) => n !== 'usr').map((n) => `/${n}`);
  const start = (args, answer) => execFile(native.program, args, answer);
  const job = native.scanAsAdmin('/', { small: 65536, skip, start });
  const r = await job.done;
  assert.ok(r.admin && r.tree.files > 0);
  await assert.rejects(native.scanAsAdmin('/', { small: 65536, start: (_a, answer) => execFile('false', answer) }).done, /rights/);
  const stopped = native.scanAsAdmin('/', { small: 65536, skip, start });
  setTimeout(() => stopped.cancel(), 20);
  assert.equal(await stopped.done, null);
  if (process.platform === 'darwin') {
    // The real script, but without the part that asks for the password.
    const lines = native.MAC_SCRIPT.map((l) => l.replace(' with administrator privileges', '').replace('> /dev/null 2>&1', ''));
    const out = execFileSync('/usr/bin/osascript', [...lines.flatMap((l) => ['-e', l]), 'prompt', '/bin/echo', "a'b", '$HOME; x']);
    assert.equal(out.toString().trim(), "a'b $HOME; x");
  }
});

test('system data is sorted into groups, and nothing counts twice', () => {
  const { breakdown } = require('../src/system-data');
  const dir = (name, ...children) => {
    const n = { kind: 'dir', name, children, size: children.reduce((s, c) => s + c.size, 0) };
    for (const c of children) c.parent = n;
    return n;
  };
  const f = (name, size) => ({ kind: 'file', name, size });
  const root = dir('/',
    dir('Users', dir('me',
      dir('Library', dir('Caches', f('a', 1)), dir('Application Support', dir('MobileSync', f('b', 20)), f('c', 300)), dir('Mail', f('d', 4000)), f('e', 50000)),
      dir('.npm', f('f', 600000)), dir('Documents', f('g', 7000000)))),
    dir('System', f('h', 80000000)), dir('private', dir('var', dir('log', f('i', 3)), f('j', 40000))),
    { kind: 'unseen', name: '', size: 1000 });
  const sizes = Object.fromEntries(breakdown(root, { swap: 100, startup: 200 }).map((g) => [g.key, g.size]));
  assert.deepEqual(sizes, { sysHidden: 600000, sysOther: 90000, sysUnseen: 700, sysAppData: 300, sysStartup: 200, sysSwap: 100, sysBackups: 20, sysLogs: 3, sysCaches: 1 });
});

test('Mac snapshots: finds one, deletes one', { skip: process.platform !== 'darwin' }, async (t) => {
  const mac = require('../src/mac-storage');
  assert.equal(mac.describe('com.apple.os.update-ABC').stamp, null, 'never deletes the ones of macOS itself');
  const helpers = await mac.helperVolumes();
  assert.ok(helpers.startup > 0, JSON.stringify(helpers));
  const { spawnSync } = require('child_process');
  const tries = [['tmutil', 'localsnapshot'], ['sudo', '-n', 'tmutil', 'localsnapshot'], ['sudo', '-n', 'tmutil', 'snapshot']].map(([cmd, ...args]) => {
    const r = spawnSync(cmd, args, { encoding: 'utf8' });
    return `${cmd} ${args.join(' ')}: ${r.status} ${r.stdout}${r.stderr}`;
  });
  tries.forEach((x) => t.diagnostic(x.replace(/\s+/g, ' ')));
  t.diagnostic(spawnSync('diskutil', ['apfs', 'listSnapshots', '/System/Volumes/Data'], { encoding: 'utf8' }).stdout);
  const own = (await mac.listSnapshots()).filter((s) => s.stamp);
  // The system itself starts from a snapshot, which shows that the list is read correctly.
  const system = await mac.listSnapshots('/');
  t.diagnostic(JSON.stringify(system));
  assert.ok(system.length && system.every((s) => s.name && !s.stamp), 'the snapshot of macOS is listed');
  if (!own.length) { t.skip('this Mac cannot make a snapshot, so deleting one was not tested'); return; }
  assert.ok(Math.abs(own.at(-1).date - Date.now()) < 600000, 'the date is right');
  assert.deepEqual(await mac.deleteSnapshots(own.map((s) => s.name), async ([cmd, ...args]) => {
    t.diagnostic(`needs administrator rights: ${spawnSync('sudo', ['-n', cmd, ...args], { encoding: 'utf8' }).stderr}`);
  }), [], 'they are gone');
});

test('permanent delete tells about every file', async (t) => {
  const { root } = sample(t);
  const top = path.join(root, 'many');
  for (let i = 0; i < 30; i++) make(path.join(top, `d${i % 3}`, `${i}.bin`), 10);
  const seen = [];
  assert.deepEqual(await remove(top, { permanent: true, check: () => null, onFile: (p) => seen.push(p) }), []);
  assert.equal(new Set(seen).size, 30);
  assert.ok(seen.every((p) => p.startsWith(top) && p.endsWith('.bin')));
});

test('a permanent delete can be stopped, and keeps what is left', async (t) => {
  const { root } = sample(t);
  const top = path.join(root, 'many');
  for (let i = 0; i < 300; i++) make(path.join(top, `d${i % 3}`, `${i}.bin`), 10);
  const signal = { stopped: false };
  let seen = 0;
  const problems = await remove(top, { permanent: true, check: () => null, signal, onFile: () => { if (++seen === 20) signal.stopped = true; } });
  assert.deepEqual(problems, []);
  assert.equal((await run(top)).files, 300 - seen);
  assert.ok(seen >= 20 && seen < 40, String(seen));
});

const { Eraser, eraseNative } = require('../src/eraser');
const many = (top, n) => { for (let i = 0; i < n; i++) make(path.join(top, `d${i % 7}`, `e${i % 50}`, `${i}.bin`), 10); };

test('the native eraser removes everything, but not what links point to', { skip: !native.program }, async (t) => {
  const { root } = sample(t);
  const top = path.join(root, 'many');
  many(top, 2000);
  for (let i = 0; i < 500; i++) make(path.join(top, 'flat', `${i} 羊.bin`), 0);
  make(path.join(root, 'target', 'safe.bin'), 10);
  fs.symlinkSync(path.join(root, 'target'), path.join(top, 'link'), 'junction');
  make(path.join(top, 'read only', 'r.bin'), 10);
  fs.chmodSync(path.join(top, 'read only', 'r.bin'), 0o444);
  make(path.join(top, ...Array(8).fill('x'.repeat(60)), 'deep.bin'), 10);
  let last = 0;
  assert.deepEqual(await eraseNative(top, { onFile: (_p, n) => { last = n; } }), []);
  assert.ok(!fs.existsSync(top));
  assert.equal(last, 2503);
  assert.ok(fs.existsSync(path.join(root, 'target', 'safe.bin')));
});

test('a folder is out of sight at once, and deleted in the background', { skip: !native.program }, async (t) => {
  const { root } = sample(t);
  const top = path.join(root, 'many');
  const list = path.join(root, 'list.json');
  many(top, 3000);
  const told = [];
  const eraser = new Eraser({ list, onProblems: (...x) => told.push(x) });
  assert.equal(await eraser.take(top, 3000), true);
  assert.ok(!fs.existsSync(top) && eraser.busy);
  assert.equal(JSON.parse(fs.readFileSync(list)).length, 1);
  many(top, 20); // a new folder of the same name is not touched
  await eraser.idle;
  assert.deepEqual([told, JSON.parse(fs.readFileSync(list)), fs.readdirSync(root).filter((n) => n.startsWith('.sheepdisk')), fs.existsSync(top)], [[], [], [], true]);
  assert.equal(await eraser.take(path.join(root, 'nothing here'), 1), false);
  assert.deepEqual(JSON.parse(fs.readFileSync(list)), []);
});

test('stopping gives the rest its name back, and a restart asks first', { skip: !native.program }, async (t) => {
  const { root } = sample(t);
  const top = path.join(root, 'many');
  const list = path.join(root, 'list.json');
  many(top, 20000);
  const told = [];
  const eraser = new Eraser({ list, onProblems: (...x) => told.push(x) });
  await eraser.take(top, 20000);
  eraser.stop();
  await eraser.idle;
  assert.deepEqual(told, [[[], true]]);
  assert.ok((await run(top)).files > 0, 'the rest is back');

  // As if the app had crashed after the rename. Entries that are not ours are ignored.
  const aside = path.join(root, '.sheepdisk-0123456789abcdef');
  fs.renameSync(top, aside);
  fs.writeFileSync(list, JSON.stringify([{ from: top, to: aside, files: 5 }, { from: path.join(root, 'x'), to: path.join(root, 'keep.bin') }, { from: path.join(root, 'x'), to: root }]));
  const count = (await run(aside)).files;
  let next = new Eraser({ list });
  next.load();
  const [left, ...others] = await next.leftOver();
  assert.deepEqual([left.folder, left.files, others.length], [top, count, 0]);
  assert.ok(left.names.length && left.names.every((n) => n.startsWith(top + path.sep)));
  assert.equal((await run(aside)).files, count, 'nothing is deleted before the user decides');
  await next.decide(false);
  assert.equal((await run(top)).files, count, 'put back');
  assert.deepEqual(JSON.parse(fs.readFileSync(list)), []);

  fs.renameSync(top, aside);
  fs.writeFileSync(list, JSON.stringify([{ from: top, to: aside, files: 5 }, { from: path.join(root, 'usb', 'a'), to: path.join(root, 'usb', path.basename(aside)), files: 1 }]));
  next = new Eraser({ list });
  next.load();
  next.update();
  assert.equal(JSON.parse(fs.readFileSync(list)).length, 2, 'closing the app again forgets nothing, not even on a disk that is not connected');
  await next.decide(true);
  await next.idle;
  assert.ok(!fs.existsSync(aside) && !fs.existsSync(top) && fs.existsSync(path.join(root, 'keep.bin')));
});

test('what cannot be deleted gets its name back', { skip: !native.program || (process.platform !== 'win32' && process.getuid() === 0) }, async (t) => {
  const { root } = sample(t);
  const top = path.join(root, 'many');
  many(top, 400);
  let end = () => {};
  if (process.platform === 'win32') {
    // A file opened without sharing. Windows then refuses the rename too, so nothing is taken away.
    const script = `$f = [IO.File]::Open('${path.join(top, 'd0', 'e0', '0.bin')}', 'Open', 'Read', 'None'); 'open'; [Console]::ReadLine()`;
    const holder = require('child_process').spawn('powershell.exe', ['-NoProfile', '-Command', script], { stdio: ['pipe', 'pipe', 'inherit'] });
    await new Promise((resolve) => { holder.stdout.once('data', resolve); });
    end = () => new Promise((resolve) => { holder.on('close', resolve); holder.stdin.end('\n'); });
  } else {
    fs.chmodSync(path.join(top, 'd0', 'e0'), 0o555);
    end = async () => fs.chmodSync(path.join(top, 'd0', 'e0'), 0o755);
  }
  const told = [];
  const eraser = new Eraser({ list: path.join(root, 'list.json'), onProblems: (left) => told.push(...left) });
  const taken = await eraser.take(top, 400);
  t.diagnostic(`taken: ${taken}`);
  await eraser.idle;
  if (!taken) told.push(...await eraseNative(top));
  t.diagnostic(JSON.stringify(told.slice(0, 3)));
  assert.ok(told.length && told.every((x) => x.path.startsWith(path.join(top, 'd0', 'e0')) && /^E(BUSY|PERM|ACCES)$/.test(x.code)));
  assert.ok(fs.existsSync(path.join(top, 'd0', 'e0', '0.bin')) && !fs.existsSync(path.join(top, 'd1')));
  await end();
});
