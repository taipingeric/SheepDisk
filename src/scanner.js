const { Worker } = require('worker_threads');
const os = require('os');
const path = require('path');

// Smaller files are summed per folder, which keeps memory low on disks with millions of files.
const SMALL_FILE = 64 * 1024;
const SLICE_MS = 60;

// On macOS these repeat or leave the startup disk, and would be counted twice.
const MAC_SKIP = ['/System/Volumes', '/Volumes', '/dev'];

/**
 * Adds up the disk space used below `root`.
 * Returns { done, cancel, progress }. `done` resolves to { tree, denied }, or null if cancelled.
 */
function scan(root, { threads = Math.max(2, Math.min(8, os.cpus().length)) } = {}) {
  const tree = { kind: 'dir', name: root, size: 0, files: 0, children: [], parent: null };
  const progress = { bytes: 0, files: 0, denied: 0, current: root };
  const queue = [{ node: tree, path: root }];
  const skip = process.platform === 'darwin' ? MAC_SKIP.filter((p) => p !== root) : [];
  const workers = [];
  let busy = 0;
  let finish;
  let fail;
  let ended = false;
  const done = new Promise((resolve, reject) => { finish = resolve; fail = reject; });

  function end(settle, value) {
    if (ended) return;
    ended = true;
    for (const w of workers) w.terminate();
    settle(value);
  }

  function feed() {
    for (const w of workers) {
      if (w.jobs || !queue.length) continue;
      // Several folders per message, but leave some for the other threads.
      const n = Math.max(1, Math.min(64, Math.ceil(queue.length / threads)));
      w.jobs = queue.splice(-n);
      busy++;
      w.postMessage(w.jobs.map((j) => j.path));
    }
    if (!busy && !queue.length && !ended) {
      total(tree);
      end(finish, { tree, denied: progress.denied });
    }
  }

  for (let i = 0; i < threads; i++) {
    const w = new Worker(path.join(__dirname, 'scan-worker.js'), { workerData: { SMALL_FILE, SLICE_MS, skip } });
    w.jobs = null;
    w.on('message', (m) => {
      if (ended) return;
      m.roots.forEach((r, k) => {
        w.jobs[k].node.children = r.children;
        if (r.denied) w.jobs[k].node.denied = true;
      });
      // A listed folder that was not opened yet may itself be one of the roots.
      for (const t of m.todo) {
        const k = m.roots.indexOf(t.node);
        queue.push(k < 0 ? t : w.jobs[k]);
      }
      progress.bytes += m.bytes;
      progress.files += m.files;
      progress.denied += m.denied;
      progress.current = m.current;
      w.jobs = null;
      busy--;
      feed();
    });
    w.on('error', (e) => end(fail, e));
    workers.push(w);
  }
  feed();
  return { done, progress, cancel: () => end(finish, null) };
}

const bySize = (a, b) => b.size - a.size;

function total(node) {
  if (node.kind !== 'dir') return;
  for (const c of node.children) {
    c.parent = node;
    total(c);
    node.size += c.size;
    node.files += c.files;
  }
  node.children.sort(bySize);
}

module.exports = { scan, bySize };
