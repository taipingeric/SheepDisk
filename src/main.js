const { app, BrowserWindow, dialog, ipcMain, shell } = require('electron');
const path = require('path');
const os = require('os');
const fs = require('./disk-fs');
const { scan } = require('./scanner');
const { Tree, detach, replace, isInside, isReal, fullPath } = require('./tree');
const { makeGuard } = require('./guard');
const { remove, isGone } = require('./remover');
const { listDrives, space } = require('./drives');

const HIDDEN_GAP = 100 * 1024 * 1024; // smaller differences are rounding, not hidden files

const check = makeGuard({ home: os.homedir() });
let win = null;
let tree = null;
let running = null;
let deleting = false;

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

async function freeSpace() {
  try { return (await space(tree.root.name)).free; } catch { return null; }
}

async function show(node) { return { ...tree.view(node), free: await freeSpace() }; }

const api = {
  platform: () => process.platform,
  drives: () => listDrives(),

  async chooseFolder() {
    const r = await dialog.showOpenDialog(win, { title: '要看哪個資料夾？', properties: ['openDirectory'] });
    return r.canceled ? null : r.filePaths[0];
  },

  async scan(target) {
    if (running) running.cancel();
    tree = null;
    let root = path.resolve(String(target));
    try { root = fs.realpathSync.native(root); } catch { /* the scan reports it as unreadable */ }
    const isDrive = path.parse(root).root === root;
    const used = isDrive ? await space(root).then((s) => s.total - s.free, () => 0) : 0;
    const job = running = scan(root);
    const timer = setInterval(() => { if (win) win.webContents.send('progress', { ...job.progress, used, root }); }, 100);
    try {
      const result = await job.done;
      if (!result) return null;
      tree = new Tree(result.tree);
      if (used - result.tree.size > HIDDEN_GAP) tree.addUnseen(used - result.tree.size);
      return { view: await show(tree.root), denied: result.denied };
    } finally {
      clearInterval(timer);
      if (running === job) running = null;
    }
  },

  cancelScan() { if (running) running.cancel(); },

  open(id) {
    const n = tree && tree.get(id);
    return n && n.kind === 'dir' ? show(n) : null;
  },

  /** Returns why an item may not be deleted, or null. */
  mayDelete(id) {
    const n = tree && tree.get(id);
    return n && isReal(n) ? check(fullPath(n)) : '找不到這個東西，請重新掃描。';
  },

  reveal(id) {
    const n = tree && tree.get(id);
    if (n && isReal(n)) shell.showItemInFolder(fullPath(n));
  },

  openTrash() {
    const { execFile } = require('child_process');
    if (process.platform === 'win32') execFile('explorer.exe', ['shell:RecycleBinFolder'], () => {});
    else shell.openPath(path.join(os.homedir(), '.Trash'));
  },

  /** The window sends ids, never paths, so only scanned items can be deleted. */
  async remove(ids, permanent, viewId) {
    if (deleting || !tree) return null;
    deleting = true;
    try {
      const problems = [];
      let view = tree.get(viewId) || tree.root;
      for (const id of ids) {
        const n = tree.get(id);
        if (!n || !isReal(n) || n === tree.root) continue;
        const p = fullPath(n);
        problems.push(...await remove(p, { permanent: permanent === true, check, trash: (x) => shell.trashItem(x) }));
        if (await isGone(p)) {
          if (isInside(view, n)) view = n.parent;
          detach(n);
        } else if (n.kind === 'dir') {
          const fresh = await scan(p).done;
          if (isInside(view, n)) view = n;
          replace(n, fresh.tree);
        }
      }
      return { view: await show(view), problems: problems.slice(0, 200), problemCount: problems.length };
    } finally {
      deleting = false;
    }
  },
};

for (const [name, fn] of Object.entries(api)) ipcMain.handle(name, (_event, ...args) => fn(...args));

app.whenReady().then(() => {
  createWindow();
  app.on('activate', () => { if (!win) createWindow(); });
});
app.on('window-all-closed', () => app.quit());
