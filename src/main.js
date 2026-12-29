const { app, BrowserWindow, Menu, clipboard, dialog, ipcMain, shell } = require('electron');
const path = require('path');
const os = require('os');
const fs = require('./disk-fs');
const { scan } = require('./scanner');
const { Tree, detach, replace, isInside, isReal, fullPath } = require('./tree');
const { makeGuard } = require('./guard');
const { adminHelps, program } = require('./native-scan');
const { remove, isGone, explain, problem } = require('./remover');
const { Eraser, eraseNative } = require('./eraser');
const { listDrives, space } = require('./drives');
const i18n = require('./i18n');
const { preview, serve } = require('./preview');
const mac = require('./mac-storage');
const { breakdown } = require('./system-data');

const { t } = i18n;

const STOP_MS = 3000;
const MANY_FILES = 300; // folders with fewer files are gone at once anyway
const HIDDEN_GAP = 100 * 1024 * 1024; // smaller differences are rounding, not hidden files

// Documents, Desktop and so on can be moved to another drive or into OneDrive, so ask the system.
const personal = ['desktop', 'documents', 'downloads', 'pictures', 'music', 'videos'].map((name) => {
  try { return app.getPath(name); } catch { return null; }
});
const check = makeGuard({ home: os.homedir(), personal });
let win = null;
let tree = null;
let running = null;
let deleting = null; // the running deletion, or null
let eraser = null; // deletes large folders in the background

function createWindow() {
  win = new BrowserWindow({
    width: 1120, height: 740, minWidth: 820, minHeight: 560, backgroundColor: '#191919', title: 'SheepDisk',
    webPreferences: { preload: path.join(__dirname, 'preload.js') },
  });
  win.removeMenu();
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  win.on('close', (e) => { if (deleting) e.preventDefault(); });
  win.on('closed', () => { if (running) running.cancel(); win = null; });
  win.loadFile(path.join(__dirname, 'ui', 'index.html'));
  return win;
}

async function freeSpace(from) {
  try { return (await space(from.root.name)).free; } catch { return null; }
}

async function show(node, from = tree) { return { ...from.view(node), free: await freeSpace(from) }; }

async function runScan(job, target, admin) {
  let root = path.resolve(String(target));
  try { root = fs.realpathSync.native(root); } catch { /* checked below */ }
  try { await fs.promises.stat(root); } catch (e) {
    // Without permission the scan still runs and reports the folder as unreadable.
    if (e.code !== 'EACCES' && e.code !== 'EPERM') throw new Error(t('missing', { root }));
  }
  const isDrive = path.parse(root).root === root;
  const used = isDrive ? await space(root).then((s) => s.total - s.free, () => 0) : 0;
  if (job.cancelled) return null;
  const inner = job.inner = scan(root, { admin });
  const timer = setInterval(() => { if (win) win.webContents.send('progress', { ...inner.progress, used, root }); }, 100);
  try {
    const result = await inner.done;
    if (!result || job.cancelled) return null;
    tree = new Tree(result.tree);
    if (used - result.tree.size > HIDDEN_GAP) tree.addUnseen(used - result.tree.size);
    return { view: await show(tree.root), denied: result.denied, refused: admin && !result.admin };
  } finally {
    clearInterval(timer);
  }
}

async function removeAll(job, scanned, ids, permanent, viewId) {
  const problems = [];
  let view = scanned.get(viewId) || scanned.root;
  const items = ids.map((id) => scanned.get(id)).filter((n) => n && isReal(n) && n !== scanned.root);
  // The recycle bin takes a folder in one piece, so there only whole items can be counted.
  const weight = (n) => (permanent ? n.files : 1);
  const state = { done: 0, total: items.reduce((s, n) => s + weight(n), 0), current: '' };
  const report = () => { if (win && deleting === job) win.webContents.send('deleting', state); };
  const timer = setInterval(report, 100);
  let finished = 0;
  try {
    for (const n of items) {
      if (job.stopped) break;
      const p = fullPath(n);
      const most = finished + weight(n);
      state.current = p;
      report();
      const onFile = (file, count) => { state.done = Math.min(count === undefined ? state.done + 1 : most - weight(n) + count, most); state.current = file; };
      problems.push(...await remove(p, { permanent, check, trash: (x) => shell.trashItem(x), onFile, signal: job, takeAway: n.files < MANY_FILES ? null : (x) => eraser.take(x, n.files), eraseFolder: program && n.files >= MANY_FILES ? eraseNative : null }));
      finished = most;
      if (!job.stopped) state.done = most;
      report();
      if (await isGone(p)) {
        if (isInside(view, n)) view = n.parent;
        detach(n);
      } else if (n.kind === 'dir') {
        const fresh = await scan(p).done;
        if (isInside(view, n)) view = n;
        replace(n, fresh.tree);
      }
    }
    return { view: await show(view, scanned), stopped: job.stopped, problems: problems.slice(0, 200), problemCount: problems.length };
  } finally { clearInterval(timer); }
}

function startEraser() {
  const tell = (name, value) => { if (win) win.webContents.send(name, value); };
  eraser = new Eraser({
    list: path.join(app.getPath('userData'), 'deleting.json'),
    async onChange(state) { tell('freeing', { ...state, free: tree ? await freeSpace(tree) : null }); },
    onProblems(left, stopped) {
      tell('notFreed', { stopped, count: left.length, problems: left.slice(0, 200).map((x) => problem(x.path, explain(x))) });
    },
  });
  eraser.load();
}

const api = {
  platform: () => process.platform,
  drives: () => listDrives(),

  /** Texts of one language, or of the current one. */
  texts: (language) => i18n.forWindow(language),

  /** Remembers a language. null follows the system. */
  setLanguage(language) { i18n.choose(language); return i18n.forWindow(); },

  async chooseFolder() {
    const r = await dialog.showOpenDialog(win, { title: t('chooseFolderTitle'), properties: ['openDirectory'] });
    return r.canceled ? null : r.filePaths[0];
  },

  /** Whether a scan of this folder would be faster as administrator. */
  asksForAdmin: (target) => adminHelps(path.resolve(String(target))),

  async scan(target, admin) {
    // A new tree would give the ids still waiting to be deleted another meaning.
    if (deleting) throw new Error(t('busyDeleting'));
    if (running) running.cancel();
    const job = running = { cancelled: false, inner: null, cancel() { this.cancelled = true; if (this.inner) this.inner.cancel(); } };
    tree = null;
    try { return await runScan(job, target, admin === true); } finally { if (running === job) running = null; }
  },

  cancelScan() { if (running) running.cancel(); },

  open(id) {
    const n = tree && tree.get(id);
    return n && n.kind === 'dir' ? show(n) : null;
  },

  /** Returns why an item may not be deleted, or null. */
  mayDelete(id) {
    const n = tree && tree.get(id);
    const reason = n && isReal(n) ? check(fullPath(n)) : 'gone';
    return reason && t(reason);
  },

  reveal(id) {
    const n = tree && tree.get(id);
    if (n && isReal(n)) shell.showItemInFolder(fullPath(n));
  },

  /** Shows Quick Look on a Mac, and returns null. Elsewhere the window shows what this returns. */
  async preview(id) {
    const n = tree && tree.get(id);
    if (!n || !isReal(n)) return null;
    if (process.platform === 'darwin') { win.previewFile(fullPath(n), n.name); return null; }
    try { return await preview(fullPath(n), id, i18n.forWindow().language); } catch { return { kind: 'none' }; }
  },

  snapshots: () => mac.listSnapshots(),

  /** Returns which ones are left, what else there is, and how much space came free. */
  async deleteSnapshots(names) {
    if (deleting) return null;
    deleting = {};
    try {
      const before = (await space('/')).free;
      const left = await mac.deleteSnapshots(names.map(String));
      return { left, freed: Math.max(0, (await space('/')).free - before), snapshots: await mac.listSnapshots() };
    } finally { deleting = null; }
  },

  /** What macOS calls "System Data", in groups. Needs a scan of the whole startup disk. */
  async systemData() {
    if (!tree || tree.root.name !== '/') return null;
    const scanned = tree;
    const helpers = await mac.helperVolumes().catch(() => undefined);
    return breakdown(scanned.root, helpers).map((g) => ({ ...g, parts: g.parts.slice(0, 50).map(({ node, size }) => ({ ...scanned.brief(node), size })) }));
  },

  async copyPath(id) {
    const n = tree && tree.get(id);
    if (n && isReal(n)) await clipboard.writeText(fullPath(n));
  },

  openTrash() {
    const { execFile } = require('child_process');
    if (process.platform === 'win32') execFile('explorer.exe', ['shell:RecycleBinFolder'], () => {});
    else shell.openPath(path.join(os.homedir(), '.Trash'));
  },

  /** The window sends ids, never paths, so only scanned items can be deleted. */
  async remove(ids, permanent, viewId) {
    if (deleting || !tree) return null;
    const job = deleting = { stopped: false, stop: null };
    // One call to the system can hang, for example while Windows waits for an answer. Then we stop waiting for it.
    const left = new Promise((resolve) => {
      job.stop = () => { job.stopped = true; if (job.kill) job.kill(); setTimeout(resolve, STOP_MS, { left: true }); };
    });
    try {
      const work = removeAll(job, tree, ids, permanent === true, viewId);
      const r = await Promise.race([work, left]);
      if (r.left) {
        work.catch(() => {});
        tree = null; // nobody knows what is still there
      }
      return r;
    } finally { deleting = null; }
  },

  freeing: () => eraser.state(),

  /** What a run that was cut short did not delete. Nothing happens to it before the user decides. */
  leftOver: () => eraser.leftOver(),
  decideLeftOver: (goOn) => eraser.decide(goOn === true),

  stopFreeing() { eraser.stop(); },

  stopRemoving() { if (deleting && deleting.stop) deleting.stop(); },
};

for (const [name, fn] of Object.entries(api)) ipcMain.handle(name, (_event, ...args) => fn(...args));

// Two copies of the app would work on the same list of folders to delete.
if (!app.requestSingleInstanceLock()) app.exit();
app.on('second-instance', () => { if (!win) createWindow(); else { if (win.isMinimized()) win.restore(); win.focus(); } });

app.whenReady().then(() => {
  i18n.start(path.join(app.getPath('userData'), 'settings.json'), app.getPreferredSystemLanguages());
  // The default Mac menu has Reload, which would throw away the window's state during a deletion.
  if (process.platform === 'darwin') {
    Menu.setApplicationMenu(Menu.buildFromTemplate([{ role: 'appMenu' }, { role: 'editMenu' }, { role: 'windowMenu' }]));
  }
  startEraser();
  serve((id) => {
    const n = tree && tree.get(id);
    return n && n.kind === 'file' ? fullPath(n) : null;
  });
  createWindow();
  app.on('activate', () => { if (!win) createWindow(); });
});
// Without a window, the app only stays until the folders in work are deleted.
app.on('window-all-closed', async () => {
  await eraser.idle;
  if (!BrowserWindow.getAllWindows().length) app.quit();
});
