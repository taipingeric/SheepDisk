// Lists files whose size differs between the two scanners. Usage: node tests/diff.js FOLDER
const fs = require('fs');
const path = require('path');
const { scanInJs } = require('../src/scanner');
const native = require('../src/native-scan');

const root = process.argv[2];
const walk = (n, at, out) => {
  for (const c of n.children) {
    const p = path.join(at, c.name || `(${c.kind})`);
    if (c.kind === 'dir') walk(c, p, out); else out.set(p, c);
  }
  return out;
};

async function main() {
  const a = walk((await native.scan(root, { small: 65536, skip: [], devices: [] }).done).tree, root, new Map());
  const b = walk((await scanInJs(root).done).tree, root, new Map());
  const rows = [];
  for (const p of new Set([...a.keys(), ...b.keys()])) {
    const [x, y] = [a.get(p), b.get(p)];
    if ((x && x.size) !== (y && y.size)) rows.push({ p, native: x && x.size, js: y && y.size });
  }
  rows.sort((r, s) => Math.abs((s.js || 0) - (s.native || 0)) - Math.abs((r.js || 0) - (r.native || 0)));
  console.log(`${rows.length} differ`);
  for (const r of rows.slice(0, 60)) {
    let st = {};
    try { st = fs.lstatSync(r.p); } catch { /* small files have no path */ }
    console.log(r.p.slice(root.length), 'native', r.native, 'js', r.js, 'links', st.nlink, 'length', st.size, 'blocks', st.blocks * 512);
  }
}

main();
