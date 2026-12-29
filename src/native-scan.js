// Runs the native scanner (native/) and turns its output into the tree the app uses.
const { execFile, spawn } = require('child_process');
const crypto = require('crypto');
const net = require('net');
const os = require('os');
const path = require('path');
const fs = require('./disk-fs');
const { t } = require('./i18n');

const file = process.platform === 'win32' ? 'sheepscan.exe' : 'sheepscan';
const SYSTEMS = { win32: 'win', darwin: 'mac', linux: 'linux' };
const program = [
  process.resourcesPath && path.join(process.resourcesPath, 'bin', file), // packaged app
  path.join(__dirname, '..', 'native', 'bin', `${SYSTEMS[process.platform]}-${process.arch}`, file), // development
].find((p) => p && fs.existsSync(p)) || null;

const KINDS = ['dir', 'file', 'small', 'dir'];
const UNREADABLE = 3;

/** Reads the format described in native/src/main.rs, in pieces of any size. */
class Parser {
  constructor(root, progress) {
    this.root = root;
    this.progress = progress;
    this.rest = Buffer.alloc(0);
    this.tree = null;
    this.open = []; // folders that still miss children: [node, how many]
    this.inTree = false;
    this.ended = false;
  }

  push(chunk) {
    const b = this.rest.length ? Buffer.concat([this.rest, chunk]) : chunk;
    let at = 0;
    for (;;) {
      const next = this.inTree ? this.node(b, at) : this.frame(b, at);
      if (next < 0) break;
      at = next;
    }
    this.rest = b.subarray(at);
  }

  /** Both readers return where the next item starts, or -1 when this one is not complete yet. */
  frame(b, at) {
    if (at >= b.length) return -1;
    if (b[at] === 84) { this.inTree = true; return at + 1; } // T
    if (b[at] === 77) { this.progress.method = 'table'; return at + 1; } // M
    if (b[at] !== 80) throw new Error('unexpected output'); // P
    if (at + 29 > b.length) return -1;
    const end = at + 29 + b.readUInt32LE(at + 25);
    if (end > b.length) return -1;
    const p = this.progress;
    p.bytes = b.readDoubleLE(at + 1);
    p.files = b.readDoubleLE(at + 9);
    p.denied = b.readDoubleLE(at + 17);
    // The scanner uses the long form of Windows paths.
    p.current = b.toString('utf8', at + 29, end).replace(/^\\\\\?\\(UNC(?=\\))?/, (_all, unc) => (unc ? '\\' : ''));
    return end;
  }

  node(b, at) {
    if (at >= b.length) return -1;
    if (this.tree && !this.open.length) {
      if (b[at] !== 69) throw new Error('unexpected output'); // E
      this.ended = true;
      return -1;
    }
    if (at + 3 > b.length) return -1;
    const kind = b[at];
    const isDir = KINDS[kind] === 'dir';
    const text = at + 3;
    const numbers = text + b.readUInt16LE(at + 1);
    const end = numbers + (isDir ? 20 : 16);
    if (end > b.length) return -1;
    const parent = this.open.at(-1);
    const node = {
      kind: KINDS[kind], name: parent ? b.utf8Slice(text, numbers) : this.root,
      size: b.readDoubleLE(numbers), files: b.readDoubleLE(numbers + 8), parent: parent ? parent[0] : null,
    };
    if (parent) {
      parent[0].children.push(node);
      if (--parent[1] === 0) this.open.pop();
    } else this.tree = node;
    if (isDir) {
      node.children = [];
      if (kind === UNREADABLE) node.denied = true;
      const count = b.readUInt32LE(numbers + 16);
      if (count) this.open.push([node, count]);
    }
    return end;
  }
}

const newProgress = (root) => ({ bytes: 0, files: 0, denied: 0, current: root, method: 'folders' });

/** Same result as scan() in scanner.js. `done` rejects when the scanner cannot run or breaks off. */
function scan(root, { small, skip, devices, threads = defaultThreads(), method = 'auto' }) {
  const progress = newProgress(root);
  const args = [root, '--small', small, '--threads', threads, '--method', method, ...skip.flatMap((p) => ['--skip', p]), ...devices.flatMap((d) => ['--device', d])];
  let child = null;
  let cancelled = false;
  const done = new Promise((resolve, reject) => {
    const parser = new Parser(root, progress);
    child = spawn(program, args.map(String), { stdio: ['ignore', 'pipe', process.env.SHEEPSCAN_TIMING ? 'inherit' : 'ignore'], windowsHide: true });
    child.on('error', reject);
    child.stdout.on('data', (chunk) => {
      if (cancelled) return;
      try { parser.push(chunk); } catch (e) { reject(e); child.kill(); }
    });
    child.on('close', (code) => {
      if (cancelled) resolve(null);
      else if (parser.ended) resolve({ tree: parser.tree, denied: progress.denied, method: progress.method });
      else reject(new Error(`it stopped with code ${code}`));
    });
  });
  return { done, progress, cancel() { cancelled = true; if (child) child.kill(); } };
}

/** Whether the file table of a disk can be read: 'yes', 'admin' (only as administrator) or 'no'. */
function tableAccess(root) {
  if (process.platform !== 'win32' || !program || !DISK.test(root)) return Promise.resolve('no');
  return new Promise((resolve) => {
    execFile(program, ['--can-read-table', root], { windowsHide: true, timeout: 5000 }, (e) => resolve(!e ? 'yes' : e.code === 1 ? 'admin' : 'no'));
  });
}

/** Whether a scan would be faster as administrator: much with the file table of Windows, a little on a Mac. */
async function adminHelps(root) {
  if (process.platform === 'darwin') return !!program && root === '/' && process.getuid() !== 0;
  return (await tableAccess(root)) === 'admin';
}

const DISK = process.platform === 'win32' ? /^[A-Z]:\\$/i : /^\/$/;
const CONNECT_MS = 30000;

// The values travel in the environment (Windows) or as arguments (Mac), so nothing in them can be read as a command.
const WINDOWS_COMMAND = 'Start-Process -FilePath $env:SHEEPSCAN_FILE -ArgumentList $env:SHEEPSCAN_ARGS -Verb RunAs -WindowStyle Hidden -ErrorAction Stop';
const MAC_SCRIPT = [
  'on run argv',
  'set command to ""',
  'repeat with part in rest of argv',
  'set command to command & quoted form of part & " "',
  'end repeat',
  'do shell script command & "> /dev/null 2>&1" with prompt (item 1 of argv) with administrator privileges',
  'end run',
];

/** Runs a command as administrator. macOS shows `why` and asks for the password. */
function runAsMacAdmin(why, command, answer) {
  return execFile('/usr/bin/osascript', [...MAC_SCRIPT.flatMap((line) => ['-e', line]), `SheepDisk: ${why}`, ...command], answer);
}

/** Starts the scanner as administrator, after the system has asked the user. `answer` gets an error when it could not. */
function startAsAdmin(args, answer) {
  if (process.platform === 'darwin') {
    return runAsMacAdmin(t('speedAdmin'), [program, ...args], answer);
  }
  const shell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const env = { ...process.env, SHEEPSCAN_FILE: program, SHEEPSCAN_ARGS: args.join(' ') };
  return execFile(shell, ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_COMMAND], { env, windowsHide: true }, answer);
}

/** A new address that only this user can listen on. */
function pipeName() {
  if (process.platform === 'win32') return { pipe: `\\\\.\\pipe\\sheepdisk-${crypto.randomBytes(16).toString('hex')}`, clean() {} };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sheepdisk-'));
  return { pipe: path.join(dir, 's'), clean() { fs.rmSync(dir, { recursive: true, force: true }); } };
}

/**
 * Like scan(), but only the scanner gets administrator rights. The system asks the user first.
 * `done` rejects when the user refuses. Tests pass their own `start`.
 */
function scanAsAdmin(root, { small, skip = [], devices = [], threads = defaultThreads(), start = startAsAdmin }) {
  const progress = newProgress(root);
  let stop = () => {};
  let cancelled = false;
  const done = new Promise((resolve, reject) => {
    if (!DISK.test(root)) throw new Error('only whole disks can be scanned as administrator');
    // A program with other rights cannot share our standard output, so it connects to us.
    const { pipe, clean } = pipeName();
    const parser = new Parser(root, progress);
    let socket = null;
    let timer = null;
    let child = null;
    const server = net.createServer((s) => {
      clearTimeout(timer);
      server.close(); // one connection is all it takes
      socket = s;
      s.on('data', (chunk) => { try { parser.push(chunk); } catch (e) { finish(e); } });
      s.on('error', () => {});
      s.on('close', () => finish(parser.ended ? null : new Error('it broke off')));
    });
    function finish(error) {
      clearTimeout(timer);
      server.close();
      if (socket) socket.destroy(); // the scanner stops when it can no longer write
      else if (cancelled && child) child.kill(); // takes the password question away
      clean();
      if (cancelled) resolve(null);
      else if (error) reject(error);
      else resolve({ tree: parser.tree, denied: progress.denied, method: progress.method, admin: true });
    }
    stop = finish;
    server.on('error', finish);
    server.listen(pipe, () => {
      if (cancelled) return;
      const args = [root, '--small', small, '--threads', threads, '--pipe', pipe, ...skip.flatMap((p) => ['--skip', p]), ...devices.flatMap((d) => ['--device', d])];
      child = start(args.map(String), (e) => {
        if (socket) return; // from here on the connection tells how it goes
        if (e) finish(new Error('no administrator rights'));
        else timer = setTimeout(() => finish(new Error('it did not start')), CONNECT_MS);
      });
    });
  });
  return { done, progress, cancel() { cancelled = true; stop(); } };
}

// Threads mostly wait for the disk, so more than one per core pays off.
const defaultThreads = () => Math.max(8, Math.min(32, os.cpus().length * 2));

module.exports = { program, scan, scanAsAdmin, tableAccess, adminHelps, runAsMacAdmin, MAC_SCRIPT };
