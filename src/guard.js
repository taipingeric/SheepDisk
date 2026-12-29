const nodePath = require('path');
const os = require('os');
const fs = require('./disk-fs');

// Reasons, as names of texts in src/locales.
const SYSTEM = 'guardSystem';
const KEEP = 'guardKeep';

const WINDOWS_ROOT_ITEMS = [
  'System Volume Information', '$Recycle.Bin', 'Recovery', 'Boot', 'EFI', 'bootmgr', 'BOOTNXT',
  'pagefile.sys', 'hiberfil.sys', 'swapfile.sys', 'DumpStack.log.tmp',
];
const SECRETS = 'guardSecrets';
const WINDOWS_PROGRAMS = [
  'Common Files', 'WindowsApps', 'ModifiableWindowsApps', 'Windows Defender', 'Windows Defender Advanced Threat Protection',
  'Windows NT', 'Windows Security', 'WindowsPowerShell', 'Internet Explorer',
];
const WINDOWS_DATA = ['Microsoft', 'Packages', 'Package Cache'];
const MAC_SYSTEM = ['/Library/Keychains', '/System', '/usr', '/bin', '/sbin', '/etc', '/var', '/private', '/dev', '/cores', '/Volumes/Recovery'];
const MAC_DATA = '/System/Volumes/Data';

/**
 * Builds check(path), which returns why a path must not be deleted (the name of a text), or null if it may be.
 * The options exist so that tests can check the rules of one system while running on the other.
 */
function makeGuard({
  platform = process.platform, home = os.homedir(), personal = [], env = process.env, exe = process.execPath,
  realpath = (p) => fs.realpathSync.native(p),
} = {}) {
  const win = platform === 'win32';
  const path = win ? nodePath.win32 : nodePath.posix;
  // Both systems ignore letter case by default.
  const same = (a, b) => a.toLowerCase() === b.toLowerCase();
  const within = (p, dir) => same(p, dir) || p.toLowerCase().startsWith(dir.toLowerCase() + path.sep);

  const programs = [env.ProgramFiles, env['ProgramFiles(x86)']].filter(Boolean);
  const system = win ? [
    env.SystemRoot || 'C:\\Windows',
    ...programs.flatMap((p) => WINDOWS_PROGRAMS.map((d) => path.join(p, d))),
    ...(env.ProgramData ? WINDOWS_DATA.map((d) => path.join(env.ProgramData, d)) : []),
  ] : MAC_SYSTEM;
  const inHome = win
    ? ['AppData', 'AppData\\Local', 'AppData\\LocalLow', 'AppData\\Roaming', 'Desktop', 'Documents', 'Downloads', 'Pictures', 'Music', 'Videos', 'OneDrive']
    : ['Library', 'Library/Application Support', 'Library/Preferences', 'Library/Keychains', 'Library/Mobile Documents',
      'Library/Mobile Documents/com~apple~CloudDocs', 'Library/Mobile Documents/com~apple~CloudDocs/Desktop',
      'Library/Mobile Documents/com~apple~CloudDocs/Documents', 'Desktop', 'Documents', 'Downloads', 'Pictures', 'Music', 'Movies'];
  const keep = [
    home, exe, ...personal, ...inHome.map((d) => path.join(home, d)),
    ...(win ? [...programs, env.ProgramData, env.OneDrive, env.OneDriveCommercial] : ['/Applications', '/Library', '/Users', '/opt']),
  ].filter(Boolean);
  // Run as administrator, `home` can belong to another account, so every account gets the same rules.
  const usersDirs = [path.dirname(home), win ? path.join(env.SystemDrive || 'C:', '\\Users') : '/Users'];

  /** Rules for a path below the folder that holds all accounts. */
  function checkAccount(p, usersDir) {
    if (same(p, usersDir) || !within(p, usersDir)) return null;
    const account = path.join(usersDir, p.slice(usersDir.length + 1).split(path.sep)[0]);
    if (same(p, account)) return 'guardAccount';
    if (!win && within(p, path.join(account, 'Library/Keychains'))) return SECRETS;
    return inHome.some((d) => within(path.join(account, d), p)) ? KEEP : null;
  }

  function checkOne(input) {
    if (!path.isAbsolute(input)) return SYSTEM;
    let p = path.normalize(input);
    const root = path.parse(p).root;
    if (p.length > root.length && p.endsWith(path.sep)) p = p.slice(0, -1);
    if (!win && p.startsWith(MAC_DATA + '/')) p = p.slice(MAC_DATA.length);
    if (p.length <= root.length) return 'guardDisk';
    if (!win && same(path.dirname(p), '/Volumes')) return 'guardDisk';
    if (system.some((s) => within(p, s))) return SYSTEM;
    if (win) {
      const first = p.slice(root.length).split('\\')[0];
      if (WINDOWS_ROOT_ITEMS.some((s) => same(s, first))) return SYSTEM;
    }
    for (const dir of usersDirs) {
      const reason = checkAccount(p, dir);
      if (reason) return reason;
    }
    if (keep.some((k) => within(k, p))) return KEEP;
    return system.some((s) => within(s, p)) ? SYSTEM : null;
  }

  return function check(p) {
    let real = p;
    try { real = realpath(p); } catch { /* unreadable or gone: the written path is all there is */ }
    return checkOne(p) || checkOne(real);
  };
}

module.exports = { makeGuard };
