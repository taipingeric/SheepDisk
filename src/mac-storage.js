// What macOS keeps on the startup disk outside the normal folders: snapshots and helper volumes.
const { execFile } = require('child_process');
const { runAsMacAdmin } = require('./native-scan');
const { t } = require('./i18n');

const DATA = '/System/Volumes/Data';
const TIME_MACHINE = /^com\.apple\.TimeMachine\.(\d{4}-\d{2}-\d{2}-\d{6})(\.local)?$/;

const run = (cmd, args, input) => new Promise((resolve, reject) => {
  const child = execFile(cmd, args, { maxBuffer: 1 << 26, timeout: 120000 }, (e, out) => (e ? reject(e) : resolve(out)));
  child.stdin.on('error', () => {});
  child.stdin.end(input);
});
const plist = async (cmd, args) => JSON.parse(await run('/usr/bin/plutil', ['-convert', 'json', '-o', '-', '-'], await run(cmd, args)));

/** Turns a name into { name, date, stamp }. Only Time Machine snapshots have a stamp, and only those may be deleted. */
function describe(name) {
  const stamp = (TIME_MACHINE.exec(name) || [])[1];
  if (!stamp) return { name, date: null, stamp: null };
  const [y, m, d, t] = stamp.split('-');
  return { name, stamp, date: new Date(y, m - 1, d, t.slice(0, 2), t.slice(2, 4), t.slice(4)).getTime() };
}

async function listSnapshots(volume = DATA) {
  const found = await plist('/usr/sbin/diskutil', ['apfs', 'listSnapshots', '-plist', volume]);
  return (found.Snapshots || []).map((s) => describe(s.SnapshotName));
}

const DELETE = 'for s; do /usr/bin/tmutil deletelocalsnapshots "$s"; done';
const asAdmin = (command) => new Promise((resolve) => { runAsMacAdmin(t('snapshotsDelete'), command, resolve); });

/**
 * Deletes Time Machine snapshots by name. Returns the names that are still there.
 * What this user may not delete is tried once more as administrator, after macOS has asked for the password.
 */
async function deleteSnapshots(names, askForRights = asAdmin) {
  const left = async () => {
    const all = new Set((await listSnapshots()).map((s) => s.name));
    return names.filter((n) => all.has(n));
  };
  const command = (some) => ['/bin/sh', '-c', DELETE, 'sh', ...some.map((n) => describe(n).stamp).filter(Boolean)];
  const [shell, ...args] = command(names);
  await run(shell, args).catch(() => {});
  const refused = (await left()).filter((n) => describe(n).stamp);
  if (refused.length) await askForRights(command(refused));
  return left();
}

/** Bytes used by the helper volumes beside the startup disk. */
async function helperVolumes() {
  const all = await plist('/usr/sbin/diskutil', ['apfs', 'list', '-plist']);
  const { device } = await dataVolume();
  const mine = all.Containers.find((c) => c.Volumes.some((v) => v.DeviceIdentifier === device));
  const size = (...roles) => (mine ? mine.Volumes : []).filter((v) => v.Roles.some((r) => roles.includes(r))).reduce((s, v) => s + v.CapacityInUse, 0);
  return { swap: size('VM'), startup: size('Preboot', 'Recovery', 'Update') };
}

async function dataVolume() {
  return { device: (await plist('/usr/sbin/diskutil', ['info', '-plist', DATA])).DeviceIdentifier };
}

module.exports = { listSnapshots, deleteSnapshots, helperVolumes, describe };
