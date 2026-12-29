// Sorts what macOS calls "System Data" into groups. Works on a finished scan of the startup disk.

// `*` is any one name and `.*` any name with a dot in front. A folder belongs to the first group that names it,
// and is then left out of every other group.
const GROUPS = [
  ['sysBackups', ['Users/*/Library/Application Support/MobileSync']],
  ['sysCaches', ['Library/Caches', 'Users/*/Library/Caches', 'private/var/folders', 'private/tmp', 'private/var/tmp']],
  ['sysLogs', ['Library/Logs', 'Users/*/Library/Logs', 'private/var/log', 'private/var/db/diagnostics', 'private/var/db/uuidtext']],
  ['sysDeveloper', ['Library/Developer', 'Users/*/Library/Developer', 'opt', 'usr/local']],
  ['sysContainers', ['Users/*/Library/Containers', 'Users/*/Library/Group Containers', 'Users/*/Library/Daemon Containers']],
  ['sysAppData', ['Library/Application Support', 'Users/*/Library/Application Support']],
  ['sysHidden', ['Users/*/.*', '.*']],
  ['sysOther', ['Library', 'private', 'Users/*/Library', 'Users/Shared']],
];
// These have a category of their own in the storage settings of macOS.
const ELSEWHERE = ['Users/*/Library/Mail', 'Users/*/Library/Messages', 'Users/*/Library/Mobile Documents', 'Users/*/Library/CloudStorage', 'Users/*/.Trash'];

function find(root, pattern) {
  let nodes = [root];
  for (const part of pattern.split('/')) {
    const fits = part === '*' ? (n) => !n.name.startsWith('.') : part === '.*' ? (n) => n.name.startsWith('.') : (n) => n.name === part;
    nodes = nodes.flatMap((n) => (n.children || []).filter((c) => (c.kind === 'dir' || c.kind === 'file') && fits(c)));
  }
  return nodes;
}

/**
 * Returns [{ key, size, parts: [{ node, size }] }], largest first.
 * `helpers` has the sizes of the volumes for memory (swap) and for starting up.
 */
function breakdown(root, helpers = { swap: 0, startup: 0 }) {
  const taken = new Map(); // node -> how much of it other groups already have, including folders on the way to them
  const claim = (n) => {
    const size = n.size - (taken.get(n) || 0);
    for (let p = n; p; p = p.parent) taken.set(p, (taken.get(p) || 0) + size);
    return size;
  };
  for (const p of ELSEWHERE) find(root, p).forEach(claim);
  const groups = GROUPS.map(([key, patterns]) => {
    const parts = patterns.flatMap((p) => find(root, p)).map((node) => ({ node, size: claim(node) })).filter((x) => x.size > 0);
    return { key, parts: parts.sort((a, b) => b.size - a.size), size: parts.reduce((s, x) => s + x.size, 0) };
  });
  const unseen = (root.children.find((n) => n.kind === 'unseen') || { size: 0 }).size;
  groups.push({ key: 'sysSwap', parts: [], size: helpers.swap }, { key: 'sysStartup', parts: [], size: helpers.startup },
    { key: 'sysUnseen', parts: [], size: Math.max(0, unseen - helpers.swap - helpers.startup) });
  return groups.filter((g) => g.size > 0).sort((a, b) => b.size - a.size);
}

module.exports = { breakdown };
