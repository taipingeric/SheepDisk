const { execFile } = require('child_process');
const path = require('path');
const fs = require('./disk-fs').promises;
const { t } = require('./i18n');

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

/** Letters of mapped network drives. `net use` answers at once, even for unreachable ones. */
function networkLetters() {
  return new Promise((resolve) => {
    execFile('net.exe', ['use'], { timeout: 2000, windowsHide: true }, (_e, out) => {
      resolve([...String(out || '').matchAll(/(?:^|\s)([A-Z]):\s+\\\\/gm)].map((m) => m[1]));
    });
  });
}

// File calls share four threads and a call to an unreachable drive can hold one for a minute.
// Two at most may go to network drives, or everything else in the app would stall too.
const NETWORK_CALLS = 2;
const asking = new Set();

async function networkDrives(letters) {
  const queue = letters.filter((c) => !asking.has(c));
  const found = [];
  const lane = async () => {
    while (queue.length) {
      const c = queue.shift();
      asking.add(c);
      try {
        const s = await space(`${c}:\\`);
        if (s.total > 0) found.push({ path: `${c}:\\`, name: `${c}:`, ...s });
      } catch { /* not reachable */ } finally { asking.delete(c); }
    }
  };
  const lanes = Array.from({ length: Math.max(0, NETWORK_CALLS - asking.size) }, lane);
  await quick(Promise.all(lanes));
  queue.length = 0;
  return [...found];
}

async function listDrives() {
  if (process.platform === 'win32') {
    const letters = [...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'];
    const network = await networkLetters();
    const local = await Promise.all(letters.filter((c) => !network.includes(c)).map((c) => drive(`${c}:\\`, `${c}:`)));
    const remote = await networkDrives(network);
    return [...local, ...remote].filter(Boolean).sort((a, b) => a.path.localeCompare(b.path));
  }
  const found = [drive('/', t('thisComputer'))];
  const volumes = process.platform === 'darwin' ? '/Volumes' : null;
  if (volumes) {
    for (const e of await fs.readdir(volumes, { withFileTypes: true })) {
      if (e.isDirectory()) found.push(drive(path.join(volumes, e.name), e.name)); // the startup disk is a link here
    }
  }
  return (await Promise.all(found)).filter(Boolean);
}

module.exports = { listDrives, space };
