// Makes an NTFS disk with difficult files and checks that the file table gives the same tree as
// opening every folder. Needs Windows and an administrator. Usage: node tests/table.js
const { execFileSync } = require('child_process');
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const native = require('../src/native-scan');

const LETTER = 'S';
const root = `${LETTER}:\\`;
const temp = fs.realpathSync.native(os.tmpdir()); // diskpart does not take short names like RUNNER~1
const image = path.join(temp, `sheepdisk-${process.pid}.vhdx`);
const run = (cmd, ...args) => execFileSync(cmd, args, { stdio: ['ignore', 'pipe', 'inherit'] });
function diskpart(...lines) {
  const script = path.join(temp, `sheepdisk-${process.pid}.txt`);
  fs.writeFileSync(script, lines.join('\r\n'));
  try { run('diskpart', '/s', script); } catch (e) { throw new Error(`diskpart: ${e.stdout}`); } finally { fs.rmSync(script); }
}
const make = (p, size) => { if (path.dirname(p) !== root) fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, Buffer.alloc(size, 'SheepDisk ')); };

function fill() {
  const sizes = [0, 10, 300, 690, 720, 5000, 9000, 70000];
  for (let i = 0; i < 8000; i++) make(path.join(root, `d${i % 7}`, `s${i % 90}`, `${i}.bin`), sizes[i % sizes.length]);
  make(path.join(root, '名字 \u{1F411}', '檔案.bin'), 200000);
  make(path.join(root, ...Array(30).fill('a rather long folder name'), 'deep.bin'), 100000);
  make(path.join(root, 'links', 'a.bin'), 300000);
  // So many names do not fit in one record.
  for (let i = 0; i < 200; i++) fs.linkSync(path.join(root, 'links', 'a.bin'), path.join(root, 'links', `one more long name of the same file ${i}.bin`));
  fs.symlinkSync(path.join(root, 'links'), path.join(root, 'junction'), 'junction');
  make(path.join(root, 'streams.bin'), 100000);
  fs.writeFileSync(path.join(root, 'streams.bin:extra'), Buffer.alloc(500000, 1));
  for (const [dir, ...how] of [['ntfs', '/c'], ['lzx', '/c', '/exe:lzx'], ['xpress', '/c', '/exe:xpress4k']]) {
    for (const size of how.length > 1 ? [400000, 3000000] : [3000, 400000, 3000000]) make(path.join(root, dir, `${size}.bin`), size);
    // It also reports a failure when one of the files is too small to become smaller.
    try { run('compact', ...how, `/s:${path.join(root, dir)}`, '*.bin'); } catch (e) { console.log(`compact ${dir}: ${e.stdout}`); }
  }
  const sparse = path.join(root, 'sparse.bin');
  make(sparse, 1000);
  run('fsutil', 'sparse', 'setflag', sparse);
  const f = fs.openSync(sparse, 'r+');
  fs.writeSync(f, 'x', 50 * 1024 * 1024);
  fs.closeSync(f);
  for (let i = 0; i < 8000; i += 3) fs.rmSync(path.join(root, `d${i % 7}`, `s${i % 90}`, `${i}.bin`));
}

function flat(n, at = '') {
  return [`${at}/${n.name} ${n.kind} ${n.size} ${n.files}`, ...(n.children || []).flatMap((c) => flat(c, `${at}/${n.name}`))].sort();
}

async function main() {
  diskpart(`create vdisk file="${image}" maximum=1024 type=expandable`, 'attach vdisk', 'create partition primary',
    'format fs=ntfs quick', `assign letter=${LETTER}`);
  try {
    fill();
    const options = { small: 65536, skip: [], devices: [] };
    const table = await native.scan(root, { ...options, method: 'table' }).done;
    const folders = await native.scan(root, { ...options, method: 'folders' }).done;
    assert.equal(table.method, 'table');
    assert.equal(folders.method, 'folders');
    // Windows keeps its own folder in the root, which only the file table can see into.
    // Which of several names of one file gets the size is a matter of order. The total of their folder must agree.
    const own = (t) => flat(t).filter((l) => !/\/links\/.* file /.test(l) && !l.includes('System Volume Information') && !l.startsWith(`/${root} `));
    const [inTable, inFolders] = [own(table.tree), own(folders.tree)];
    const only = (x, y) => { const other = new Set(y); return x.filter((l) => !other.has(l)); };
    console.log('only in the table', only(inTable, inFolders).slice(0, 40), 'only in the folders', only(inFolders, inTable).slice(0, 40));
    assert.equal(inTable.join('\n') === inFolders.join('\n'), true, 'the trees are the same');
    console.log(`${table.tree.files} files agree`);

    const admin = await native.scanAsAdmin(root, { small: 65536 }).done;
    assert.equal(admin.method, 'table');
    assert.deepEqual(flat(admin.tree), flat(table.tree));
    assert.equal(await native.tableAccess(root), 'yes');
    assert.equal(await native.tableAccess(path.join(root, 'links')), 'no');
    console.log('FILE TABLE PASSED');
  } finally {
    diskpart(`select vdisk file="${image}"`, 'detach vdisk');
    fs.rmSync(image);
  }
}

main().catch((e) => { console.error(e); process.exitCode = 1; });
