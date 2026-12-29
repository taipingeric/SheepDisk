// Drives the real window on a made-up folder and saves screenshots.
// Usage: electron tests/ui.js OUTPUT_DIR
const { app, BrowserWindow, clipboard, ipcMain, shell } = require('electron');
const fs = require('fs');
const path = require('path');
const assert = require('assert');

const out = path.resolve(process.argv.at(-1));
const demo = path.join(out, `demo-${process.pid}`);
fs.rmSync(path.join(out, 'profile'), { recursive: true, force: true });
app.setPath('userData', path.join(out, 'profile'));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function makeDemo() {
  let seed = 7;
  const rnd = (n) => { seed = (seed * 16807) % 2147483647; return seed % n; };
  const tops = ['影片', '照片', 'Games', 'Downloads', 'Projects', 'Music', 'Backup', 'VMs', 'Docs', 'Misc'];
  tops.forEach((top, i) => {
    for (let j = 0; j < 7; j++) for (let k = 0; k < 4; k++) {
      const dir = path.join(demo, top, `sub${j}`, j % 2 ? '' : `in${k}`);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, `file${k}.bin`), Buffer.alloc((70 + rnd(900) / (i + 1) / (j + 1)) * 1024, 1));
    }
  });
  // Built as raw bytes under another name: Electron's fs would treat a .asar path as an archive.
  require('original-fs').writeFileSync(path.join(demo, 'app.asar'), Buffer.alloc(300 * 1024, 1));
}

async function main() {
  makeDemo();
  // As if the app had been closed by force in the middle of a deletion.
  const cut = path.join(out, `cut-${process.pid}`);
  const aside = path.join(out, '.sheepdisk-0123456789abcdef');
  for (let i = 0; i < 150; i++) {
    fs.mkdirSync(path.join(aside, `d${i % 5}`), { recursive: true });
    fs.writeFileSync(path.join(aside, `d${i % 5}`, `${i}.bin`), Buffer.alloc(9000, 1));
  }
  fs.mkdirSync(path.join(out, 'profile'), { recursive: true });
  fs.writeFileSync(path.join(out, 'profile', 'deleting.json'), JSON.stringify([{ from: cut, to: aside, files: 400 }]));
  require('../src/main.js');
  await app.whenReady();
  await wait(100);
  const win = BrowserWindow.getAllWindows()[0];
  const js = (code) => win.webContents.executeJavaScript(code);
  const until = async (code) => { for (let i = 0; i < 200; i++) { if (await js(code)) return; await wait(50); } assert.fail(`never true: ${code}`); };
  const shot = async (name) => { await wait(150); fs.writeFileSync(path.join(out, `${name}.png`), (await win.webContents.capturePage()).toPNG()); console.log('saved', name); };
  win.webContents.on('console-message', (e) => { if (e.level === 'error') { console.log('PAGE ERROR', e.message); process.exitCode = 1; } });
  if (win.webContents.isLoading()) await new Promise((r) => win.webContents.once('did-finish-load', r));

  // First start: the language question. Every language must fit the window.
  await until("$('firstLanguage').open");
  await shot('0-language');
  await js("[...$('languages').children].find((b) => b.lang === 'zh-TW').click()");
  await until("document.documentElement.lang === 'zh-TW'");
  await js("$('languageDone').click()");
  await until("$('unfinished').open");
  assert.equal(await js("$('unfinishedList').querySelector('b').textContent"), cut);
  assert.match(await js("$('unfinishedList').textContent"), /150 個檔案.*還有 50 個檔案/s);
  await shot('16-unfinished');
  assert.ok(fs.existsSync(aside), 'nothing is deleted before the answer');
  await js("$('putBack').click()");
  await until("!$('home').hidden && document.querySelectorAll('.drive').length > 0");
  assert.ok(fs.existsSync(path.join(cut, 'd0', '0.bin')) && !fs.existsSync(aside), 'the files are back');
  fs.rmSync(cut, { recursive: true });
  await until("document.querySelectorAll('.drive').length > 0");
  await shot('1-home');
  assert.equal((await js('disk.texts()')).asked, true, 'the language is remembered');
  assert.equal(JSON.parse(fs.readFileSync(path.join(out, 'profile', 'settings.json'), 'utf8')).language, 'zh-TW');
  js(`startScan(${JSON.stringify(demo)})`);
  await until("!$('result').hidden");
  await wait(200);
  assert.ok(await js("view.rows.some(r => r.name === 'app.asar' && r.kind === 'file')"), 'asar is a plain file');
  await shot('2-chart');

  // Real mouse input on the chart: hover, then click the first slice of the inner ring.
  const at = await js(`(() => { const b = $('chart').getBoundingClientRect(), s = chart.segs[0], r = (chart.ringAt(1) + chart.ringAt(2)) / 2,
    a = (s.a0 + s.a1) / 2 * Math.PI * 2; return { x: Math.round(b.left + b.width / 2 + r * Math.sin(a)), y: Math.round(b.top + b.height / 2 - r * Math.cos(a)), id: s.node.id }; })()`);
  win.webContents.sendInputEvent({ type: 'mouseMove', x: at.x, y: at.y });
  await until("!$('tip').hidden");
  await shot('3-hover');
  for (const type of ['mouseDown', 'mouseUp']) win.webContents.sendInputEvent({ type, x: at.x, y: at.y, button: 'left', clickCount: 1 });
  await until(`view.id === ${at.id}`);
  await wait(120);
  await shot('4-zooming');
  await until('!chart.zoom');
  await shot('5-inside');
  await js('goUp()');
  await until('view.trail.length === 1');
  await js(`open(${at.id})`);
  await until(`view.id === ${at.id}`);

  // Space shows a preview, the arrow keys go on to the next one. macOS has its own window for this.
  if (process.platform !== 'darwin') {
    const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
    const show = path.join(demo, 'show');
    fs.mkdirSync(show);
    fs.writeFileSync(path.join(show, 'a.png'), Buffer.concat([Buffer.from(png, 'base64'), Buffer.alloc(400000)]));
    fs.writeFileSync(path.join(show, 'b.txt'), '羊 SheepDisk\n'.repeat(20000));
    fs.writeFileSync(path.join(show, 'c.bin'), Buffer.alloc(100000));
    await js(`startScan(${JSON.stringify(show)})`);
    const key = (keyCode) => { for (const type of ['keyDown', 'keyUp']) win.webContents.sendInputEvent({ type, keyCode }); };
    await js("$('rows').children[0].focus()");
    key('Space');
    await until("$('preview').open && $('previewBox').querySelector('img')?.naturalWidth === 1");
    key('Down');
    await until("$('previewName').textContent === 'b.txt' && $('previewBox').textContent.startsWith('羊 SheepDisk')");
    await shot('10-preview');
    key('Down');
    await until("$('previewName').textContent === 'c.bin'");
    key('Space');
    await until("!$('preview').open && !$('previewBox').children.length");
    fs.rmSync(show, { recursive: true });
    await js(`startScan(${JSON.stringify(demo)})`);
    await js(`open(view.slices[0].id)`);
    await until('view.trail.length === 2');
  }

  // The right-click menu copies the full path.
  await js("$('rows').children[0].dispatchEvent(new MouseEvent('contextmenu', { clientX: 700, clientY: 250, bubbles: true, cancelable: true }))");
  await shot('13-menu');
  await clipboard.clear();
  await js("[...$('menu').children].find((b) => b.textContent === '複製完整路徑').click()");
  for (let i = 0; i < 40 && !(await clipboard.readText()); i++) await wait(50);
  assert.equal(await clipboard.readText(), await js('view.rows[0].path'), 'the full path is copied');

  const before = await js('({ size: view.size, victim: view.rows[0], child: view.rows[0] && view.slices[0].children[0] })');
  await js('collect(view.slices[0].children[0])');
  await js('collect(view.rows[0])');
  await js('collect(view.slices[0].children[0])');
  assert.equal(await js('basket.size'), 1, 'parent and child count once');
  await js('ask()');
  await shot('6-confirm');
  await js("$('erase').click(); $('erase').click()");
  await wait(200);
  assert.ok(fs.existsSync(before.victim.path), 'a double click only asks again');
  await until("!$('erase').disabled");
  await js("window.told = []; disk.onDeleting((p) => told.push({ ...p, bar: $('deleteBar').value, shown: !$('deleting').hidden, path: $('deletePath').textContent }))");
  await js("$('erase').click()");
  await until("!$('dialog').open");
  const told = await js('told');
  assert.ok(told.length >= 2 && told.every((p) => p.shown && p.path === p.current && p.current.startsWith(before.victim.path)), JSON.stringify(told));
  assert.deepEqual([told[0].done, told.at(-1).done, told.at(-1).bar], [0, before.victim.files, 1], 'the bar runs to the end');
  assert.ok(!fs.existsSync(before.victim.path), 'deleted');
  assert.equal(await js('view.size'), before.size - before.victim.size, 'total went down');
  await shot('7-after');

  const [removed, rescan] = await js(`Promise.all([
    disk.remove([view.rows[0].id], true, view.id), disk.scan(${JSON.stringify(demo)}).then(() => 'scanned', messageOf)])`);
  assert.equal(removed.problemCount, 0);
  assert.match(rescan, /還在刪除/, 'no scan during a deletion');
  await js(`startScan(${JSON.stringify(path.join(demo, 'gone'))})`);
  await until("$('dialog').open");
  assert.match(await js("$('dialogList').textContent"), /^找不到/, 'a missing folder is an error');
  await js("$('no').click()");
  js(`startScan(${JSON.stringify(demo)})`);
  await until("!$('result').hidden");

  // The question about administrator rights. The demo folder is no disk, so the scan goes on without.
  ipcMain.removeHandler('asksForAdmin');
  ipcMain.handle('asksForAdmin', () => true);
  await js("localStorage.removeItem('scanSpeed')");
  js(`startScan(${JSON.stringify(demo)})`);
  await until("$('speed').open");
  await shot('8-speed');
  await js("$('speed').close()");
  assert.ok(await js("!$('result').hidden"), 'closing the question starts nothing');
  js(`startScan(${JSON.stringify(demo)})`);
  await until("$('speed').open");
  await js("$('speedKeep').checked = true; $('speedAdmin').click()");
  await until("!$('result').hidden && !$('denied').hidden");
  await js("startScan(rootPath)");
  assert.ok(await js("!$('speed').open"), 'the choice is remembered');
  await js("localStorage.removeItem('scanSpeed')");

  // Every language, on the screen with the most text.
  await js("$('denied').hidden = true; collect(view.rows[0])");
  await until('basket.size === 1');
  for (const code of Object.keys((await js('disk.texts()')).names)) {
    await js(`disk.texts('${code}').then((l) => { applyLanguage(l); render(view, false); })`);
    assert.ok(await js("document.body.scrollWidth <= innerWidth && [...document.querySelectorAll('header, #basket, aside')].every((e) => e.scrollWidth <= e.clientWidth + 1)"), `${code} fits`);
    await shot(`lang-${code}`);
  }
  await js("disk.setLanguage('ar').then(applyLanguage).then(() => { render(view, false); ask(); })");
  await shot('9-arabic');
  await js("$('no').click(); disk.setLanguage('zh-TW').then(applyLanguage).then(() => { $('clear').click(); render(view, false); })");

  // The Mac panels, with made-up answers so that they can be seen on every system.
  const fake = (name, fn) => { ipcMain.removeHandler(name); ipcMain.handle(name, fn); };
  const snap = (stamp, date) => ({ name: `com.apple.TimeMachine.${stamp}.local`, stamp, date });
  let snaps = [snap('2026-12-28-101500', Date.UTC(2026, 11, 28, 10, 15)), snap('2026-12-29-101500', Date.UTC(2026, 11, 29, 10, 15)), { name: 'com.apple.os.update-1', stamp: null, date: null }];
  fake('snapshots', () => snaps);
  fake('deleteSnapshots', (_e, names) => { snaps = snaps.filter((s) => !names.includes(s.name)); return { left: [], freed: 5e9, snapshots: snaps }; });
  const part = await js('view.rows[0]');
  fake('systemData', () => [
    { key: 'sysCaches', size: 9e9, parts: [{ ...part, size: 6e9 }, { ...part, path: '/private/var/folders', size: 3e9 }] },
    { key: 'sysUnseen', size: 7e9, parts: [] }, { key: 'sysSwap', size: 2e9, parts: [] }]);
  await js("$('deleteSlow').hidden = false; working = true; fillDialog(t('deleting'), '', t('deletingNote'), []); showDeleting({ done: 12345, total: 48210, current: view.rows[0].path + '/node_modules/example/index.js' })");
  await shot('14-deleting');
  await js("working = false; $('dialog').close()");
  await js('showSystemData()');
  await js("$('panelList').querySelector('details').open = true");
  await shot('11-system-data');
  await js('showSnapshots()');
  await shot('12-snapshots');
  assert.ok(await js("$('panelDelete').disabled"), 'nothing is chosen at first');
  await js("$('panelList').querySelector('input').click(); $('panelDelete').click()");
  await until("!$('panelDelete').disabled");
  assert.equal(snaps.length, 3, 'the first click only asks again');
  await js("$('panelDelete').click()");
  await until("$('panelNote').textContent.includes('已刪除 1 個')");
  assert.equal(await js("$('panelList').querySelectorAll('input').length"), 1, 'only the chosen one is gone');
  await js("$('panelClose').click()");

  // A large folder is gone from the window at once, and its space comes back in the background.
  const big = path.join(demo, 'big');
  for (let i = 0; i < 30000; i++) {
    if (i % 100 === 0) fs.mkdirSync(path.join(big, `d${i / 100}`), { recursive: true });
    fs.writeFileSync(path.join(big, `d${Math.floor(i / 100)}`, `${i}.bin`), 'x');
  }
  await js("localStorage.setItem('scanSpeed', 'normal')");
  await js(`startScan(${JSON.stringify(demo)})`);
  await js("window.freed = []; disk.onFreeing((p) => freed.push({ ...p, shown: !$('freeing').hidden }))");
  await js("collect([...$('rows').children].find((li) => li.node?.name === 'big').node)");
  await until('basket.size === 1');
  await js('ask()');
  await js("$('erase').click()");
  await until("!$('erase').disabled");
  const clicked = performance.now();
  await js("$('erase').click()");
  await until("!$('dialog').open");
  console.log(`30,000 files out of sight after ${Math.round(performance.now() - clicked)} ms`);
  assert.ok(!fs.existsSync(big) && await js("!view.rows.some((r) => r.name === 'big')"));
  await until('freed.length && !freed.at(-1).active');
  assert.ok(await js("freed.some((p) => p.active && p.shown) && $('freeing').hidden"));
  assert.ok(!fs.readdirSync(demo).some((n) => n.startsWith('.sheepdisk')), 'nothing is left behind');
  await js("showFreeing({ active: true, done: 84210, total: 226957, free: 5e11 })");
  await shot('15-freeing');
  await js('showFreeing({ active: false, done: 0, total: 0 })');

  // The system does not answer: the user can stop, and the late answer does no harm.
  const { trashItem } = shell;
  let answer = null;
  shell.trashItem = () => new Promise((resolve) => { answer = resolve; });
  await js('collect(view.rows[0])');
  await until('basket.size === 1');
  await js('ask()');
  await js("$('recycle').click()");
  while (!answer) await wait(20);
  await js("$('stop').click()");
  await until("!$('home').hidden && $('dialogTitle').textContent === '已停止'");
  await js("$('no').click()");
  await js("localStorage.setItem('scanSpeed', 'normal')");
  js(`startScan(${JSON.stringify(demo)})`);
  await until("!$('result').hidden");
  answer();
  shell.trashItem = trashItem;
  await wait(200);
  assert.equal(await js('disk.open(view.id).then((v) => v.size === view.size)'), true, 'the new scan is untouched');

  // One small real trip to the recycle bin.
  await js("collect(view.rows.find(r => r.name === 'app.asar'))");
  await js('ask()');
  await js("$('recycle').click()");
  await until("!$('dialog').open || $('dialogTitle').textContent.includes('沒刪掉')");
  console.log('recycle:', await js("$('dialog').open ? $('dialogList').textContent : 'ok'"));
  assert.ok(!require('original-fs').existsSync(path.join(demo, 'app.asar')), 'moved to the recycle bin');
  console.log('UI PASSED');
}

main().catch((e) => { console.error(e); process.exitCode = 1; }).finally(() => app.exit(process.exitCode || 0));
