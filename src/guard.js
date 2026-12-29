const nodePath = require('path');
const os = require('os');
const fs = require('./disk-fs');

const SYSTEM = '這是系統的一部分，刪了電腦會壞掉。';
const KEEP = '這是重要的資料夾，或裡面有重要的資料夾。可以點進去刪裡面的東西。';

const WINDOWS_ROOT_ITEMS = [
  'System Volume Information', '$Recycle.Bin', 'Recovery', 'Boot', 'EFI', 'bootmgr', 'BOOTNXT',
  'pagefile.sys', 'hiberfil.sys', 'swapfile.sys', 'DumpStack.log.tmp',
];
const MAC_SYSTEM = ['/System', '/usr', '/bin', '/sbin', '/etc', '/var', '/private', '/dev', '/cores', '/Volumes/Recovery'];
const MAC_DATA = '/System/Volumes/Data';

/**
 * Builds check(path), which returns why a path must not be deleted, or null if it may be.
 * The options exist so that tests can check the rules of one system while running on the other.
 */
function makeGuard({
  platform = process.platform, home = os.homedir(), env = process.env, exe = process.execPath,
  realpath = (p) => fs.realpathSync.native(p),
} = {}) {
  const win = platform === 'win32';
  const path = win ? nodePath.win32 : nodePath.posix;
  // Both systems ignore letter case by default.
  const same = (a, b) => a.toLowerCase() === b.toLowerCase();
  const within = (p, dir) => same(p, dir) || p.toLowerCase().startsWith(dir.toLowerCase() + path.sep);

  const system = win ? [env.SystemRoot || 'C:\\Windows'] : MAC_SYSTEM;
  const inHome = win
    ? ['AppData', 'AppData\\Local', 'AppData\\LocalLow', 'AppData\\Roaming', 'Desktop', 'Documents', 'Downloads', 'Pictures', 'Music', 'Videos', 'OneDrive']
    : ['Library', 'Library/Application Support', 'Library/Preferences', 'Library/Keychains', 'Library/Mobile Documents', 'Desktop', 'Documents', 'Downloads', 'Pictures', 'Music', 'Movies'];
  const keep = [
    home, exe, ...inHome.map((d) => path.join(home, d)),
    ...(win ? [env.ProgramFiles, env['ProgramFiles(x86)'], env.ProgramData, env.OneDrive] : ['/Applications', '/Library', '/Users', '/opt']),
  ].filter(Boolean);

  function checkOne(input) {
    if (!path.isAbsolute(input)) return SYSTEM;
    let p = path.normalize(input);
    const root = path.parse(p).root;
    if (p.length > root.length && p.endsWith(path.sep)) p = p.slice(0, -1);
    if (!win && p.startsWith(MAC_DATA + '/')) p = p.slice(MAC_DATA.length);
    if (p.length <= root.length) return '不能刪除整個硬碟。';
    if (!win && same(path.dirname(p), '/Volumes')) return '不能刪除整個硬碟。';
    if (system.some((s) => within(p, s) || within(s, p))) return SYSTEM;
    if (win) {
      const first = p.slice(root.length).split('\\')[0];
      if (WINDOWS_ROOT_ITEMS.some((s) => same(s, first))) return SYSTEM;
    }
    if (same(path.dirname(p), path.dirname(home))) return '這是整個個人資料夾。可以點進去刪裡面的東西。';
    return keep.some((k) => within(k, p)) ? KEEP : null;
  }

  return function check(p) {
    let real = p;
    try { real = realpath(p); } catch { /* unreadable or gone: the written path is all there is */ }
    return checkOne(p) || checkOne(real);
  };
}

module.exports = { makeGuard };
