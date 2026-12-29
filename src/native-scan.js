// Runs the native scanner (native/) and turns its output into the tree the app uses.
const { spawn } = require('child_process');
const os = require('os');
const path = require('path');
const fs = require('./disk-fs');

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

/** Same result as scan() in scanner.js. `done` rejects when the scanner cannot run or breaks off. */
function scan(root, { small, skip, devices, threads = defaultThreads() }) {
  const progress = { bytes: 0, files: 0, denied: 0, current: root };
  const args = [root, '--small', small, '--threads', threads, ...skip.flatMap((p) => ['--skip', p]), ...devices.flatMap((d) => ['--device', d])];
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
      else if (parser.ended) resolve({ tree: parser.tree, denied: progress.denied });
      else reject(new Error(`it stopped with code ${code}`));
    });
  });
  return { done, progress, cancel() { cancelled = true; if (child) child.kill(); } };
}

// Threads mostly wait for the disk, so more than one per core pays off.
const defaultThreads = () => Math.max(8, Math.min(32, os.cpus().length * 2));

module.exports = { program, scan };
