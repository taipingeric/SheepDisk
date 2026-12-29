/* global t */
/* exported Sunburst, formatSize, formatPercent, titleOf */
const TAU = Math.PI * 2;

/** Writes a number the way the language does: 1.5 or 1,5. */
function decimal(n, min, max = min) {
  return n.toLocaleString(`${document.documentElement.lang}-u-nu-latn`, { minimumFractionDigits: min, maximumFractionDigits: max, useGrouping: false });
}

function sizeParts(b) {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let u = 0;
  while (b >= 1000 && u < units.length - 1) { b /= 1024; u++; }
  return [decimal(b, u === 0 || b >= 100 ? 0 : b >= 10 ? 1 : 2), units[u]];
}

/** Within text from right to left, a size still reads "4 MB". */
function formatSize(b) {
  const s = sizeParts(b).join(' ');
  return document.dir === 'rtl' ? `\u2066${s}\u2069` : s;
}

function formatPercent(part, whole) {
  const p = whole ? (100 * part) / whole : 0;
  return p > 0 && p < 0.1 ? `<${decimal(0.1, 1)}%` : `${decimal(p, 0, 1)}%`;
}

function titleOf(n) {
  if (n.kind === 'small') return t('small', { n: n.files });
  if (/^\.sheepdisk-[0-9a-f]{16}$/.test(n.name)) return t('deleting'); // see src/eraser.js
  if (n.kind === 'unseen') return t('unseen');
  if (n.kind === 'rest') return t('rest', { n: n.count });
  return n.name;
}

/**
 * Multi-ring pie chart. The centre is the open folder and each ring outwards is one level deeper.
 * Angles are fractions of a turn, clockwise from the top.
 */
class Sunburst {
  static RINGS = 6;
  static HOLE = 0.24; // centre radius as a share of the full radius
  static ANIM_MS = 380;
  static SURFACE = [25, 25, 25];
  static GREY = [92, 92, 92];
  static PALETTE = [[51, 140, 237], [231, 102, 36], [0, 168, 136], [210, 142, 5], [226, 77, 139], [10, 172, 35], [152, 135, 239], [235, 98, 99]];

  /** Colour of the i-th child of the open folder. The list uses it too, so it acts as the legend. */
  static childColor(n, i) {
    if (n.kind === 'rest') return Sunburst.mix(Sunburst.GREY, Sunburst.SURFACE, 0.45);
    if (n.kind !== 'dir') return Sunburst.GREY;
    return Sunburst.PALETTE[i] || [125, 135, 148];
  }

  static mix(a, b, t) { return a.map((v, i) => Math.round(v + (b[i] - v) * t)); }
  static css(c) { return `rgb(${c.join()})`; }

  constructor(canvas, handlers) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.on = handlers; // open, up, pick, menu, hover, dragStart, isTaken
    this.segs = [];
    this.view = null;
    this.hot = null;
    this.zoom = null;
    new ResizeObserver(() => this.resize()).observe(canvas);
    canvas.addEventListener('mousemove', (e) => this.move(e));
    canvas.addEventListener('mouseleave', () => this.setHot(null));
    canvas.addEventListener('click', (e) => this.click(e));
    canvas.addEventListener('contextmenu', (e) => {
      const { seg } = this.hit(e);
      if (seg && seg.node.id) this.on.menu(seg.node, e);
    });
    canvas.addEventListener('dragstart', (e) => {
      const { seg } = this.hit(e);
      if (seg && seg.node.path) this.on.dragStart(seg.node, e); else e.preventDefault();
    });
  }

  resize() {
    const r = this.canvas.getBoundingClientRect();
    const scale = window.devicePixelRatio;
    this.w = r.width;
    this.h = r.height;
    this.canvas.width = Math.round(r.width * scale);
    this.canvas.height = Math.round(r.height * scale);
    this.ctx.setTransform(scale, 0, 0, scale, 0, 0);
    this.draw();
  }

  show(view, animate) {
    const old = this.view;
    this.view = view;
    this.segs = [];
    this.hot = null;
    const { mix, GREY, SURFACE } = Sunburst;
    const lay = (list, start, depth, color) => {
      let a = start;
      list.forEach((n, i) => {
        const turn = n.size / view.size;
        const c = color(n, i);
        this.segs.push({ node: n, a0: a, a1: a + turn, depth, color: c });
        // Children keep the family hue; alternate shades keep neighbours apart.
        if (n.children) {
          lay(n.children, a, depth + 1, (k, ki) => (k.kind === 'dir' ? mix(c, SURFACE, ki % 2 ? 0.22 : 0.1) : mix(mix(c, GREY, 0.7), SURFACE, 0.15)));
        }
        a += turn;
      });
    };
    if (view.size > 0) lay(view.slices, 0, 1, Sunburst.childColor);

    this.zoom = null;
    if (animate && old && old.id !== view.id && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
      const place = (outer, inner) => {
        const i = inner.trail.findIndex((t) => t.id === outer.id);
        return i < 0 ? null : { ...inner.trail[i], depth: inner.trail.length - 1 - i };
      };
      const into = place(old, view);
      const out = place(view, old);
      const p = into || out;
      if (p && p.to - p.from > 1e-6) this.zoom = { ...p, into: !!into, start: performance.now() };
    }
    if (this.zoom) requestAnimationFrame(() => this.tick()); else this.draw();
  }

  tick() {
    if (this.zoom && performance.now() - this.zoom.start >= Sunburst.ANIM_MS) this.zoom = null;
    this.draw();
    if (this.zoom) requestAnimationFrame(() => this.tick());
  }

  get radius() { return Math.max(10, Math.min(this.w, this.h) / 2 - 10); }

  /** Inner radius of a ring; depth may be fractional during the zoom. */
  ringAt(depth) {
    const r = this.radius;
    const hole = r * Sunburst.HOLE;
    return depth < 1 ? hole * Math.max(0, depth) : Math.min(r, hole + ((depth - 1) * (r - hole)) / Sunburst.RINGS);
  }

  trace(a0, a1, r0, r1) {
    const { ctx } = this;
    const x = this.w / 2;
    const y = this.h / 2;
    const s = a0 * TAU - Math.PI / 2;
    const e = a1 * TAU - Math.PI / 2;
    ctx.beginPath();
    ctx.arc(x, y, r1, s, e);
    if (a1 - a0 > 0.9999) ctx.moveTo(x + r0 * Math.cos(e), y + r0 * Math.sin(e));
    ctx.arc(x, y, r0, e, s, true);
    ctx.closePath();
  }

  /** Position of a slice now, part-way through a zoom if one is running. */
  placed(s) {
    const z = this.zoom;
    if (!z) return s;
    const t = 1 - (1 - Math.min(1, (performance.now() - z.start) / Sunburst.ANIM_MS)) ** 3;
    const w = z.to - z.from;
    const clamp = (v) => Math.max(0, Math.min(1, v));
    const b = z.into
      ? [z.from + s.a0 * w, z.from + s.a1 * w, s.depth + z.depth]
      : [clamp((s.a0 - z.from) / w), clamp((s.a1 - z.from) / w), s.depth - z.depth];
    return { a0: b[0] + (s.a0 - b[0]) * t, a1: b[1] + (s.a1 - b[1]) * t, depth: b[2] + (s.depth - b[2]) * t };
  }

  draw() {
    const { ctx, view } = this;
    if (!this.w || !this.h) return;
    ctx.clearRect(0, 0, this.w, this.h);
    if (!view) return;
    ctx.strokeStyle = Sunburst.css(Sunburst.SURFACE);
    ctx.lineWidth = 1.2;
    for (const s of this.segs) {
      const p = this.placed(s);
      const r0 = this.ringAt(p.depth);
      const r1 = this.ringAt(p.depth + 1);
      if (p.a1 - p.a0 < 1e-5 || r1 - r0 < 0.5) continue;
      ctx.globalAlpha = this.on.isTaken(s.node) ? 0.25 : 1;
      ctx.fillStyle = Sunburst.css(s.color);
      this.trace(p.a0, p.a1, r0, r1);
      ctx.fill();
      ctx.stroke();
    }
    ctx.globalAlpha = 1;
    if (this.hot && this.hot !== 'hole' && !this.zoom) {
      const h = this.hot;
      this.trace(h.a0, h.a1, this.ringAt(h.depth), this.ringAt(h.depth + 1));
      ctx.fillStyle = '#ffffff3c';
      ctx.fill();
      ctx.strokeStyle = '#fff';
      ctx.lineWidth = 2;
      ctx.stroke();
    }
    this.drawCentre();
  }

  drawCentre() {
    const { ctx } = this;
    const x = this.w / 2;
    const y = this.h / 2;
    const r = this.radius * Sunburst.HOLE;
    const canUp = this.view.trail.length > 1;
    const [num, unit] = sizeParts(this.view.size);
    const font = getComputedStyle(document.body).fontFamily;
    ctx.beginPath();
    ctx.arc(x, y, Math.max(1, r - 3), 0, TAU);
    ctx.fillStyle = this.hot === 'hole' && canUp ? '#3a3a3a' : '#262626';
    ctx.fill();
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = '#efefef';
    ctx.font = `600 ${Math.max(14, r * 0.42)}px ${font}`;
    ctx.fillText(num, x, y - r * 0.18);
    ctx.fillStyle = '#a5a5a5';
    ctx.font = `${Math.max(11, r * 0.18)}px ${font}`;
    ctx.fillText(unit, x, y + r * 0.2);
    if (canUp) {
      ctx.font = `${Math.max(11, r * 0.14)}px ${font}`;
      ctx.fillText(t('up'), x, y + r * 0.58);
    }
  }

  hit(e) {
    const b = this.canvas.getBoundingClientRect();
    const dx = e.clientX - b.left - this.w / 2;
    const dy = e.clientY - b.top - this.h / 2;
    const r = Math.hypot(dx, dy);
    const a = (Math.atan2(dx, -dy) / TAU + 1) % 1;
    if (!this.view || this.zoom) return {};
    if (r < this.ringAt(1)) return { hole: true };
    return { seg: this.segs.find((s) => a >= s.a0 && a < s.a1 && r >= this.ringAt(s.depth) && r < this.ringAt(s.depth + 1)) };
  }

  setHot(hot, e) {
    this.on.hover(hot && hot !== 'hole' ? hot.node : null, e);
    if (hot !== this.hot) { this.hot = hot; this.draw(); }
  }

  /** Lights up a slice when its list row is hovered. */
  highlight(id) {
    this.hot = this.segs.find((s) => s.node.id === id) || null;
    this.draw();
  }

  move(e) {
    const { seg, hole } = this.hit(e);
    this.canvas.style.cursor = seg || (hole && this.view.trail.length > 1) ? 'pointer' : 'default';
    this.canvas.draggable = !!(seg && seg.node.path);
    this.setHot(seg || (hole ? 'hole' : null), e);
  }

  click(e) {
    const { seg, hole } = this.hit(e);
    if (hole) this.on.up();
    else if (seg && seg.node.kind === 'dir') this.on.open(seg.node.id);
    else if (seg && seg.node.id) this.on.pick(seg.node.id);
  }
}
