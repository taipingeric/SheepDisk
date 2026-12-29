// Builds the native scanner for this computer's system into native/bin, where packaging picks it up.
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const TARGETS = {
  win32: [['x86_64-pc-windows-msvc', 'win-x64']],
  darwin: [['aarch64-apple-darwin', 'mac-arm64'], ['x86_64-apple-darwin', 'mac-x64']],
  linux: [['x86_64-unknown-linux-gnu', 'linux-x64']],
};
const file = process.platform === 'win32' ? 'sheepscan.exe' : 'sheepscan';
// The Windows program must not depend on a separately installed Visual C++ runtime.
const env = { ...process.env, ...(process.platform === 'win32' ? { RUSTFLAGS: '-C target-feature=+crt-static' } : {}) };
const run = (cmd, ...args) => execFileSync(cmd, args, { cwd: __dirname, stdio: 'inherit', env });

for (const [target, name] of TARGETS[process.platform]) {
  run('rustup', 'target', 'add', target);
  run('cargo', 'build', '--release', '--target', target);
  const dir = path.join(__dirname, 'bin', name);
  fs.mkdirSync(dir, { recursive: true });
  fs.copyFileSync(path.join(__dirname, 'target', target, 'release', file), path.join(dir, file));
}
