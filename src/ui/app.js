/* global disk, makeT, Sunburst, formatSize, formatPercent, titleOf */
const $ = (id) => document.getElementById(id);
const basket = new Map(); // id -> { id, name, path, size }
let view = null;
let rootPath = null;
let mac = false;
let t = null; // t('files', { n: 3 }) gives a text in the language of the user
let separator = '/';
let eraseArmed = false;
let working = false;
let armTimer = null;

// Electron puts its own English text in front of errors from the main process.
const messageOf = (e) => e.message.replace(/^Error invoking remote method '\w+': (Error: )?/, '');

function el(tag, props = {}, ...kids) {
  const e = Object.assign(document.createElement(tag), props);
  e.append(...kids);
  return e;
}

function screen(name) {
  for (const s of document.querySelectorAll('.screen')) s.hidden = s.id !== name;
}

const inside = (p, dir) => p === dir || p.startsWith(dir.endsWith(separator) ? dir : dir + separator);
const isTaken = (n) => !!n.path && [...basket.values()].some((b) => inside(n.path, b.path));

// ---- Language ----

function applyLanguage(l) {
  t = makeT(l.texts, l.language);
  document.documentElement.lang = l.language;
  document.dir = l.rtl ? 'rtl' : 'ltr';
  for (const e of document.querySelectorAll('[data-t]')) e.textContent = t(e.dataset.t);
  $('language').replaceChildren(
    el('option', { value: '', textContent: `${t('followSystem')} (${l.names[l.system]})` }),
    ...Object.entries(l.names).map(([value, textContent]) => el('option', { value, textContent })));
  $('language').value = l.chosen || '';
}

/** Asked on the first start. The window changes with every click, so the user sees the result. */
async function askLanguage(l) {
  let choice = l.language;
  const buttons = Object.entries(l.names).map(([code, name]) => {
    const b = el('button', { textContent: name, lang: code, ariaPressed: String(code === choice) });
    b.onclick = async () => {
      choice = code;
      for (const other of buttons) other.ariaPressed = String(other === b);
      const next = await disk.texts(code);
      if (choice === code) applyLanguage(next);
    };
    return b;
  });
  $('languages').replaceChildren(...buttons);
  $('firstLanguage').showModal();
  buttons.find((b) => b.ariaPressed === 'true').focus();
  await new Promise((resolve) => {
    $('languageDone').onclick = () => $('firstLanguage').close();
    $('firstLanguage').onclose = resolve;
  });
  applyLanguage(await disk.setLanguage(choice));
}

// ---- Drives ----

async function showHome() {
  basket.clear();
  view = null;
  screen('home');
  $('forgetSpeed').hidden = !localStorage.getItem(SPEED);
  const list = await disk.drives();
  $('drives').replaceChildren(...list.map((d) => {
    const used = 1 - d.free / d.total;
    const b = el('button', { className: 'drive' },
      el('div', {}, el('b', { textContent: d.name }), el('span', { className: 'dim', textContent: t('driveSpace', { free: formatSize(d.free), total: formatSize(d.total) }) })),
      el('progress', { max: 1, value: used, className: used > 0.9 ? 'full' : '' }));
    b.onclick = () => startScan(d.path);
    return b;
  }));
}

// ---- Scanning ----

function showProgress(p) {
  $('busyTitle').textContent = t('scanning', { root: p.root });
  if (p.used) { $('busyBar').max = p.used; $('busyBar').value = p.bytes; } else $('busyBar').removeAttribute('value');
  $('busyInfo').textContent = `${formatSize(p.bytes)} · ${t('files', { n: p.files })}`;
  $('busyPath').textContent = p.current;
}

const SPEED = 'scanSpeed'; // 'admin' or 'normal' once the user wants the choice remembered

/** Resolves to true (as administrator), false (normal) or null (the user closed the question). */
function askSpeed() {
  const d = $('speed');
  $('speedKeep').checked = false;
  $('speedText').textContent = t(mac ? 'speedTextMac' : 'speedText');
  $('speedNote').textContent = t(mac ? 'speedNoteMac' : 'speedNote');
  d.showModal();
  return new Promise((resolve) => {
    const answer = (choice) => {
      if (choice && $('speedKeep').checked) localStorage.setItem(SPEED, choice);
      d.onclose = null; // it comes late, and could end the next question
      d.close();
      resolve(choice && choice === 'admin');
    };
    d.onclose = () => answer(null);
    $('speedNormal').onclick = () => answer('normal');
    $('speedAdmin').onclick = () => answer('admin');
  });
}

async function startScan(path) {
  let admin = false;
  if (await disk.asksForAdmin(path)) {
    const kept = localStorage.getItem(SPEED);
    admin = kept ? kept === 'admin' : await askSpeed();
    if (admin === null) return;
  }
  basket.clear();
  showProgress({ root: path, used: 0, bytes: 0, files: 0, current: '' });
  screen('busy');
  let r;
  try {
    r = await disk.scan(path, admin);
  } catch (e) {
    await showHome();
    tell(t('scanFailed'), messageOf(e));
    return;
  }
  if (!r) { showHome(); return; }
  rootPath = path;
  $('denied').hidden = !r.denied && !r.refused;
  $('denied').textContent = [
    ...(r.refused ? [t('refused')] : []),
    ...(r.denied ? [t('denied', { n: r.denied }), t(mac ? 'deniedMac' : 'deniedWindows')] : []),
  ].join(' ');
  screen('result');
  render(r.view, false);
}

// ---- Chart and list ----

const chart = new Sunburst($('chart'), {
  open, pick, isTaken,
  up: goUp,
  menu: showMenu,
  hover(n, e) {
    for (const li of $('rows').children) li.classList.toggle('hot', !!n && li.dataset.id === String(n.id));
    const tip = $('tip');
    tip.hidden = !n;
    if (!n) return;
    tip.children[0].textContent = titleOf(n);
    tip.children[1].textContent = `${formatSize(n.size)} · ${formatPercent(n.size, view.size)}`;
    const box = $('chartBox').getBoundingClientRect();
    tip.style.left = `${Math.min(e.clientX - box.left + 16, box.width - tip.offsetWidth)}px`;
    const y = e.clientY - box.top + 18;
    tip.style.top = `${y + tip.offsetHeight > box.height ? y - tip.offsetHeight - 26 : y}px`;
  },
  dragStart,
});

async function open(id) {
  const v = await disk.open(id);
  if (v) render(v, true);
}

function goUp() {
  if (view && view.trail.length > 1) open(view.trail.at(-2).id);
}

function render(v, animate) {
  view = v;
  $('tip').hidden = true;
  chart.show(v, animate);
  $('viewName').textContent = v.name;
  $('viewInfo').textContent = `${formatSize(v.size)} · ${t('files', { n: v.files })}`;
  $('collectView').hidden = v.trail.length === 1;
  $('free').textContent = v.free === null ? '' : t('free', { free: formatSize(v.free) });
  $('crumbs').replaceChildren(...v.trail.flatMap((step, i) => {
    const b = el('button', { textContent: step.name, title: step.name });
    b.onclick = () => open(step.id);
    return i ? [document.dir === 'rtl' ? '‹' : '›', b] : [b];
  }));
  $('rows').replaceChildren(...v.rows.map(row));
  if (v.moreRows) $('rows').append(el('li', { className: 'dim', textContent: t('moreRows', { n: v.moreRows }) }));
  $('rows').scrollTop = 0;
  renderBasket();
}

const HINTS = { small: 'smallHint', unseen: 'unseenHint' };

function row(n, i) {
  const dot = el('i');
  dot.style.background = Sunburst.css(Sunburst.childColor(n, i));
  const add = el('button', { textContent: '+', title: t('collect'), className: n.path ? '' : 'none' });
  add.onclick = (e) => { e.stopPropagation(); collect(n); };
  const li = el('li', { className: n.kind, tabIndex: 0, title: n.path || (HINTS[n.kind] ? t(HINTS[n.kind]) : ''), draggable: !!n.path },
    dot, el('span', { className: 'name cut', textContent: titleOf(n) }), el('span', { className: 'size', textContent: formatSize(n.size) }), add);
  li.dataset.id = n.id;
  li.node = n;
  li.onclick = () => (n.kind === 'dir' ? open(n.id) : pick(n.id));
  li.onmouseenter = () => chart.highlight(n.id);
  li.onmouseleave = () => chart.highlight(null);
  li.oncontextmenu = (e) => showMenu(n, e);
  li.ondragstart = (e) => dragStart(n, e);
  li.onkeydown = (e) => {
    if (e.target !== li) return;
    if (e.key === 'Enter') li.onclick();
    if (e.key === 'Delete') collect(n);
  };
  return li;
}

/** Marks a file in the list. Files deeper in the chart are not listed, so nothing happens for them. */
function pick(id) {
  for (const li of $('rows').children) {
    const on = li.dataset.id === String(id);
    li.classList.toggle('picked', on);
    if (on) li.scrollIntoView({ block: 'nearest' });
  }
}

function showMenu(n, e) {
  e.preventDefault();
  if (!n.path) return;
  const item = (text, fn) => el('button', { textContent: text, onclick: () => { $('menu').hidden = true; fn(); } });
  const m = $('menu');
  m.replaceChildren(
    ...(n.kind === 'dir' ? [item(t('open'), () => open(n.id))] : []),
    item(t(mac ? 'showInFinder' : 'showInExplorer'), () => disk.reveal(n.id)),
    item(t('collect'), () => collect(n)));
  m.hidden = false;
  m.style.left = `${Math.min(e.clientX, innerWidth - m.offsetWidth - 4)}px`;
  m.style.top = `${Math.min(e.clientY, innerHeight - m.offsetHeight - 4)}px`;
}

// ---- Basket ----

let dragged = null;
function dragStart(n, e) {
  dragged = n;
  e.dataTransfer.effectAllowed = 'move';
  e.dataTransfer.setData('text/plain', n.name);
}

async function collect(n) {
  if (!n.path || isTaken(n)) return;
  const reason = await disk.mayDelete(n.id);
  if (reason) { tell(t('cannotDelete'), `${n.path}\n\n${reason}`); return; }
  for (const b of [...basket.values()]) if (inside(b.path, n.path)) basket.delete(b.id); // n covers these
  basket.set(n.id, n);
  renderBasket();
}

const basketSize = () => [...basket.values()].reduce((s, n) => s + n.size, 0);

function renderBasket() {
  $('chips').replaceChildren(...[...basket.values()].map((n) => {
    const b = el('button', { textContent: `× ${n.name}`, title: t('takeOut', { path: n.path }) });
    b.onclick = () => { basket.delete(n.id); renderBasket(); };
    return b;
  }));
  $('basketText').textContent = basket.size ? t('basket', { n: basket.size, size: formatSize(basketSize()) }) : t('basketEmpty');
  $('ask').disabled = $('clear').disabled = !basket.size;
  for (const li of $('rows').children) if (li.node) li.classList.toggle('taken', isTaken(li.node));
  $('collectView').disabled = isTaken(view);
  chart.draw();
}

// ---- Dialog ----

function fillDialog(title, list, note, buttons) {
  $('dialogTitle').textContent = title;
  $('dialogList').textContent = list;
  $('dialogNote').textContent = note;
  for (const id of ['no', 'erase', 'recycle']) $(id).hidden = !buttons.includes(id);
  if (!$('dialog').open) $('dialog').showModal();
}

function tell(title, text) {
  $('no').textContent = t('ok');
  fillDialog(title, text, '', ['no']);
}

function disarm() {
  clearTimeout(armTimer);
  eraseArmed = false;
  $('erase').disabled = false;
  $('erase').textContent = t('erase');
}

function ask() {
  disarm();
  $('no').textContent = t('cancel');
  fillDialog(t('confirmTitle', { n: basket.size, size: formatSize(basketSize()) }),
    [...basket.values()].map((n) => `${formatSize(n.size)}　${n.path}`).join('\n'),
    t('confirmNote'), ['no', 'erase', 'recycle']);
  $('no').focus();
}

async function run(permanent) {
  working = true;
  fillDialog(t('deleting'), '', t('deletingNote'), []);
  let r;
  try {
    r = await disk.remove([...basket.keys()], permanent, view.id);
  } catch (e) {
    tell(t('deleteError'), `${messageOf(e)}\n${t('deleteErrorNote')}`);
    return;
  } finally {
    working = false;
  }
  if (!r) { tell(t('notYet'), t('notYetNote')); return; }
  basket.clear();
  render(r.view, false);
  if (r.problemCount) tell(t('problems', { n: r.problemCount }), r.problems.join('\n'));
  else $('dialog').close();
}

// ---- Wiring ----

$('choose').onclick = async () => { const p = await disk.chooseFolder(); if (p) startScan(p); };
$('forgetSpeed').onclick = () => { localStorage.removeItem(SPEED); $('forgetSpeed').hidden = true; };
$('language').onchange = async () => { applyLanguage(await disk.setLanguage($('language').value || null)); showHome(); };
$('trash').onclick = () => disk.openTrash();
$('cancelScan').onclick = () => disk.cancelScan();
$('goHome').onclick = showHome;
$('rescan').onclick = () => startScan(rootPath);
$('reveal').onclick = () => disk.reveal(view.id);
$('collectView').onclick = () => collect(view);
$('clear').onclick = () => { basket.clear(); renderBasket(); };
$('ask').onclick = ask;
$('no').onclick = () => $('dialog').close();
$('recycle').onclick = () => run(false);
$('erase').onclick = () => {
  if (eraseArmed) { run(true); return; }
  eraseArmed = true;
  $('erase').textContent = t('eraseAgain');
  // A double click must not count as the confirmation.
  $('erase').disabled = true;
  armTimer = setTimeout(() => { $('erase').disabled = false; }, 1000);
};
$('dialog').addEventListener('cancel', (e) => { if (working) e.preventDefault(); });
// Chromium closes a dialog on the second Esc even when the first was refused.
$('dialog').addEventListener('close', () => { if (working) $('dialog').showModal(); });

const drop = $('basket');
drop.ondragover = (e) => { if (dragged) { e.preventDefault(); drop.classList.add('over'); } };
drop.ondragleave = () => drop.classList.remove('over');
drop.ondrop = (e) => { e.preventDefault(); drop.classList.remove('over'); if (dragged) collect(dragged); };
document.addEventListener('dragend', () => { dragged = null; drop.classList.remove('over'); });
document.addEventListener('mousedown', (e) => { if (!$('menu').contains(e.target)) $('menu').hidden = true; });
document.addEventListener('keydown', (e) => {
  if (document.querySelector('dialog[open]') || $('result').hidden) return;
  if (e.key === 'Escape' && !$('menu').hidden) $('menu').hidden = true;
  else if (e.key === 'Escape' || e.key === 'Backspace') goUp();
});

disk.onProgress(showProgress);
disk.platform().then(async (p) => {
  mac = p === 'darwin';
  separator = p === 'win32' ? '\\' : '/';
  const l = await disk.texts();
  applyLanguage(l);
  if (!l.asked) await askLanguage(l);
  showHome();
});
