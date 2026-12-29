// Reads folders for scanner.js. Works on one job for a short time slice, then hands back what
// it built plus the folders it has not opened yet, so that the work stays spread evenly.
const { parentPort, workerData } = require('worker_threads');
const path = require('path');
const fs = require('./disk-fs');
const { SMALL_FILE, SLICE_MS, devices } = workerData;
const skip = new Set(workerData.skip);

function sizeOnDisk(st) {
  // `blocks` counts 512-byte units really in use, so cloud-only and sparse files come out right.
  return Number.isFinite(st.blocks) ? st.blocks * 512 : st.size;
}

function read(node, dir, todo, out) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (e) {
    // A folder that vanished during the scan is not a permission problem.
    if (e.code !== 'ENOENT') { node.denied = true; out.denied++; }
    return;
  }
  let smallSize = 0;
  let smallCount = 0;
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    let isDir = entry.isDirectory();
    if (!isDir) {
      let st;
      try { st = fs.lstatSync(full); } catch { continue; }
      // Windows lists OneDrive folders as links; lstat tells them apart from real links.
      if (st.isSymbolicLink()) continue;
      isDir = st.isDirectory();
      if (!isDir) {
        const size = sizeOnDisk(st);
        if (st.nlink > 1) {
          // One file with several names. Only the main thread knows if another name was counted.
          // Windows file numbers need more digits than a plain number holds.
          let id;
          try { id = fs.lstatSync(full, { bigint: true }); } catch { continue; }
          out.links.push({ list: node.children, key: `${id.dev}:${id.ino}`, name: entry.name, size });
          continue;
        }
        out.bytes += size;
        out.files++;
        if (size < SMALL_FILE) { smallSize += size; smallCount++; }
        else node.children.push({ kind: 'file', name: entry.name, size, files: 1 });
        continue;
      }
    }
    if (skip.has(full)) continue;
    if (devices) {
      // Another disk or a network share mounted here is not part of this disk.
      try { if (!devices.includes(fs.lstatSync(full).dev)) continue; } catch { /* reading it reports the problem */ }
    }
    const child = { kind: 'dir', name: entry.name, size: 0, files: 0, children: [] };
    node.children.push(child);
    todo.push({ node: child, path: full });
  }
  if (smallCount) node.children.push({ kind: 'small', name: '', size: smallSize, files: smallCount });
}

parentPort.on('message', (dirs) => {
  const roots = dirs.map(() => ({ children: [] }));
  const todo = dirs.map((d, i) => ({ node: roots[i], path: d }));
  const out = { bytes: 0, files: 0, denied: 0, links: [], current: dirs[0] };
  const end = Date.now() + SLICE_MS;
  while (todo.length && Date.now() < end) {
    const job = todo.pop();
    out.current = job.path;
    read(job.node, job.path, todo, out);
  }
  // Structured clone keeps identity within a message: todo[].node still points into roots.
  parentPort.postMessage({ roots, todo, ...out });
});
