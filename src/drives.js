const path = require('path');
const fs = require('./disk-fs').promises;

async function space(p) {
  const s = await fs.statfs(p);
  return { total: s.blocks * s.bsize, free: s.bfree * s.bsize };
}

// An unreachable network drive can hang for a long time, so slow drives are left out.
const quick = (promise) => Promise.race([promise, new Promise((r) => setTimeout(r, 1500, null))]);

async function drive(p, name) {
  try {
    const s = await quick(space(p));
    return s && s.total > 0 ? { path: p, name, ...s } : null;
  } catch { return null; }
}

async function listDrives() {
  if (process.platform === 'win32') {
    const letters = [...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'];
    return (await Promise.all(letters.map((c) => drive(`${c}:\\`, `${c}:`)))).filter(Boolean);
  }
  const found = [drive('/', '這台電腦')];
  const volumes = process.platform === 'darwin' ? '/Volumes' : null;
  if (volumes) {
    for (const e of await fs.readdir(volumes, { withFileTypes: true })) {
      if (e.isDirectory()) found.push(drive(path.join(volumes, e.name), e.name)); // the startup disk is a link here
    }
  }
  return (await Promise.all(found)).filter(Boolean);
}

module.exports = { listDrives, space };
