const path = require('path');
const { bySize } = require('./scanner');

const RINGS = 6;
const MIN_TURN = 0.7 / 360; // thinner slices are merged into one
const MAX_ROWS = 500;

const isReal = (n) => n.kind === 'dir' || n.kind === 'file';
const fullPath = (n) => (n.parent ? path.join(fullPath(n.parent), n.name) : n.name);

function isInside(node, ancestor) {
  for (let n = node; n; n = n.parent) if (n === ancestor) return true;
  return false;
}

function grow(node, size, files) {
  for (let n = node; n; n = n.parent) {
    n.size += size;
    n.files += files;
    n.children.sort(bySize);
  }
}

function detach(node) {
  node.parent.children = node.parent.children.filter((c) => c !== node);
  grow(node.parent, -node.size, -node.files);
}

/** Swaps in the contents of a fresh scan of the same folder. */
function replace(node, fresh) {
  const ds = fresh.size - node.size;
  const df = fresh.files - node.files;
  Object.assign(node, { children: fresh.children, size: fresh.size, files: fresh.files, denied: fresh.denied });
  for (const c of node.children) c.parent = node;
  if (node.parent) grow(node.parent, ds, df);
}

/** Holds the scanned tree and gives the window only the part it can draw. */
class Tree {
  constructor(root) {
    this.root = root;
    this.byId = new Map();
    this.lastId = 0;
  }

  /** Adds an entry for used space that the scan could not see. */
  addUnseen(size) {
    this.root.children.push({ kind: 'unseen', name: '', size, files: 0, parent: this.root });
    grow(this.root, size, 0);
  }

  id(node) {
    if (!node.id) { node.id = ++this.lastId; this.byId.set(node.id, node); }
    return node.id;
  }

  get(id) {
    const n = this.byId.get(id);
    return n && isInside(n, this.root) && this.attached(n) ? n : null;
  }

  attached(node) {
    for (let n = node; n.parent; n = n.parent) if (!n.parent.children.includes(n)) return false;
    return true;
  }

  brief(n) {
    return { id: this.id(n), kind: n.kind, name: n.name, size: n.size, files: n.files, path: isReal(n) ? fullPath(n) : null };
  }

  /** Everything needed to draw one open folder. */
  view(node) {
    const whole = node.size || 1;
    const slices = (dir, depth) => {
      const out = [];
      for (let i = 0; i < dir.children.length; i++) {
        const n = dir.children[i];
        if (n.size / whole < MIN_TURN) {
          const rest = dir.children.slice(i);
          out.push({ kind: 'rest', count: rest.length, size: rest.reduce((s, c) => s + c.size, 0) });
          break;
        }
        const s = this.brief(n);
        if (n.kind === 'dir' && depth < RINGS) s.children = slices(n, depth + 1);
        out.push(s);
      }
      return out;
    };

    // Where this folder sits inside each folder above it, as fractions of a turn. Drives the zoom.
    const trail = [];
    let start = 0;
    for (let n = node; n; n = n.parent) {
      trail.unshift({ id: this.id(n), name: n.name, from: start / (n.size || 1), to: (start + node.size) / (n.size || 1) });
      if (n.parent) for (const c of n.parent.children) { if (c === n) break; start += c.size; }
    }
    return {
      ...this.brief(node),
      trail,
      slices: slices(node, 1),
      rows: node.children.slice(0, MAX_ROWS).map((c) => this.brief(c)),
      moreRows: Math.max(0, node.children.length - MAX_ROWS),
    };
  }
}

module.exports = { Tree, detach, replace, isInside, isReal, fullPath };
