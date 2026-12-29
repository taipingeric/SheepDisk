const { Worker } = require('worker_threads');
const os = require('os');
const path = require('path');
const fs = require('./disk-fs');
const native = require('./native-scan');

// Smaller files are summed per folder, which keeps memory low on disks with millions of files.
const SMALL_FILE = 64 * 1024;
const SLICE_MS = 60;

// On macOS these repeat or leave the startup disk, and would be counted twice.
const MAC_SKIP = ['/System/Volumes', '/Volumes', '/dev'];

/** The device numbers that belong to the scanned disk, or null where mounts show up as links. */
function devicesOf(root) {
  if (process.platform === 'win32') return null;
  const dev = (p) => { try { return fs.statSync(p).dev; } catch { return null; } };
  const own = dev(root);
  if (own === null) return null;
  // The macOS startup disk is a pair of volumes that look like one.
  const pair = process.platform === 'darwin' ? [dev('/'), dev('/System/Volumes/Data')] : [];
  return pair.includes(own) ? pair : [own];
}

const skipFor = (root) => (process.platform === 'darwin' ? MAC_SKIP.filter((p) => p !== root) : []);

/**
 * Adds up the disk space used below `root`.
 * Returns { done, cancel, progress }. `done` resolves to { tree, denied }, or null if cancelled.
 * With `admin`, the scanner asks the system for administrator rights, and goes on without when refused.
 * Uses the fast native scanner, or plain JavaScript when that one is missing or fails.
 */
function scan(root, { admin = false } = {}) {
  let job = null;
  let cancelled = false;
  const run = async () => {
    if (admin && native.program) {
      job = native.scanAsAdmin(root, { small: SMALL_FILE, skip: skipFor(root), devices: devicesOf(root) || [] });
      try { return await job.done; } catch (e) { console.warn('scan as administrator failed:', e.message); }
      if (cancelled) return null;
    }
    if (native.program) {
      job = native.scan(root, { small: SMALL_FILE, skip: skipFor(root), devices: devicesOf(root) || [] });
      try { return await job.done; } catch (e) { console.warn('native scan failed:', e.message); }
      if (cancelled) return null;
    }
    job = scanInJs(root);
    return job.done;
  };
  const done = run();
  return { done, get progress() { return job.progress; }, cancel() { cancelled = true; job.cancel(); } };
}

function scanInJs(root, { threads = Math.max(2, Math.min(8, os.cpus().length)) } = {}) {
  const tree = { kind: 'dir', name: root, size: 0, files: 0, children: [], parent: null };
  const progress = { bytes: 0, files: 0, denied: 0, current: root };
  const queue = [{ node: tree, path: root }];
  const skip = skipFor(root);
  const devices = devicesOf(root);
  const seen = new Set(); // files with several names that were counted already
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

  /** Adds files with several names. The first name found gets the size, the others count as 0. */
  function addLinks(links) {
    const smalls = new Map();
    for (const { list, key, name, size } of links) {
      const own = seen.has(key) ? 0 : size;
      seen.add(key);
      progress.bytes += own;
      progress.files++;
      if (size >= SMALL_FILE) { list.push({ kind: 'file', name, size: own, files: 1 }); continue; }
      let small = smalls.get(list) || list.find((c) => c.kind === 'small');
      if (!small) { small = { kind: 'small', name: '', size: 0, files: 0 }; list.push(small); }
      smalls.set(list, small);
      small.size += own;
      small.files++;
    }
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
    const w = new Worker(path.join(__dirname, 'scan-worker.js'), { workerData: { SMALL_FILE, SLICE_MS, skip, devices } });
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
      addLinks(m.links);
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

module.exports = { scan, scanInJs, bySize };
