/* global disk, Sunburst, formatSize, formatPercent, titleOf */
const $ = (id) => document.getElementById(id);
const basket = new Map(); // id -> { id, name, path, size }
let view = null;
let rootPath = null;
let mac = false;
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
      el('div', {}, el('b', { textContent: d.name }), el('span', { className: 'dim', textContent: `剩 ${formatSize(d.free)}，共 ${formatSize(d.total)}` })),
      el('progress', { max: 1, value: used, className: used > 0.9 ? 'full' : '' }));
    b.onclick = () => startScan(d.path);
    return b;
  }));
}

// ---- Scanning ----

function showProgress(p) {
  $('busyTitle').textContent = `正在掃描 ${p.root}`;
  if (p.used) { $('busyBar').max = p.used; $('busyBar').value = p.bytes; } else $('busyBar').removeAttribute('value');
  $('busyInfo').textContent = `${formatSize(p.bytes)} · ${p.files.toLocaleString()} 個檔案`;
  $('busyPath').textContent = p.current;
}

const SPEED = 'scanSpeed'; // 'admin' or 'normal' once the user wants the choice remembered

/** Resolves to true (as administrator), false (normal) or null (the user closed the question). */
function askSpeed() {
  const d = $('speed');
  $('speedKeep').checked = false;
  d.returnValue = '';
  d.showModal();
  return new Promise((resolve) => {
    d.onclose = () => {
      if (d.returnValue && $('speedKeep').checked) localStorage.setItem(SPEED, d.returnValue);
      resolve(d.returnValue ? d.returnValue === 'admin' : null);
    };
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
    tell('掃描失敗', messageOf(e));
    return;
  }
  if (!r) { showHome(); return; }
  rootPath = path;
  $('denied').hidden = !r.denied && !r.refused;
  $('denied').textContent = (r.refused ? '沒有取得系統管理員權限，所以用一般方式掃描。' : '') + (!r.denied ? '' : `有 ${r.denied.toLocaleString()} 個資料夾沒有權限看，大小沒算進去。` + (mac
    ? '想看的話：系統設定 → 隱私權與安全性 → 完全取用磁碟，打開 SheepDisk。'
    : '想看的話：掃描整個硬碟，並選「用系統管理員權限掃描」。'));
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
  $('viewInfo').textContent = `${formatSize(v.size)} · ${v.files.toLocaleString()} 個檔案`;
  $('collectView').hidden = v.trail.length === 1;
  $('free').textContent = v.free === null ? '' : `剩 ${formatSize(v.free)}`;
  $('crumbs').replaceChildren(...v.trail.flatMap((t, i) => {
    const b = el('button', { textContent: t.name, title: t.name });
    b.onclick = () => open(t.id);
    return i ? ['›', b] : [b];
  }));
  $('rows').replaceChildren(...v.rows.map(row));
  if (v.moreRows) $('rows').append(el('li', { className: 'dim', textContent: `還有 ${v.moreRows.toLocaleString()} 項比較小的` }));
  $('rows').scrollTop = 0;
  renderBasket();
}

const HINTS = {
  small: '小於 64 KB 的檔案，合在一起算',
  unseen: '硬碟說有用掉，但掃描看不到。通常是系統還原點、快照，或沒有權限的資料夾。',
};

function row(n, i) {
  const dot = el('i');
  dot.style.background = Sunburst.css(Sunburst.childColor(n, i));
  const add = el('button', { textContent: '+', title: '放進待刪籃', className: n.path ? '' : 'none' });
  add.onclick = (e) => { e.stopPropagation(); collect(n); };
  const li = el('li', { className: n.kind, tabIndex: 0, title: n.path || HINTS[n.kind], draggable: !!n.path },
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
    ...(n.kind === 'dir' ? [item('打開', () => open(n.id))] : []),
    item(mac ? '在 Finder 顯示' : '在檔案總管顯示', () => disk.reveal(n.id)),
    item('放進待刪籃', () => collect(n)));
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
  if (reason) { tell('這個不能刪', `${n.path}\n\n${reason}`); return; }
  for (const b of [...basket.values()]) if (inside(b.path, n.path)) basket.delete(b.id); // n covers these
  basket.set(n.id, n);
  renderBasket();
}

const basketSize = () => [...basket.values()].reduce((s, n) => s + n.size, 0);

function renderBasket() {
  $('chips').replaceChildren(...[...basket.values()].map((n) => {
    const b = el('button', { textContent: `× ${n.name}`, title: `${n.path}（點一下拿出來）` });
    b.onclick = () => { basket.delete(n.id); renderBasket(); };
    return b;
  }));
  $('basketText').textContent = basket.size ? `待刪籃：${basket.size} 項，${formatSize(basketSize())}` : '待刪籃是空的。把不要的東西拖進來，或按 +。';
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
  $('no').textContent = '知道了';
  fillDialog(title, text, '', ['no']);
}

function disarm() {
  clearTimeout(armTimer);
  eraseArmed = false;
  $('erase').disabled = false;
  $('erase').textContent = '永久刪除';
}

function ask() {
  disarm();
  $('no').textContent = '取消';
  const bin = mac ? '垃圾桶' : '資源回收筒';
  $('recycle').textContent = `移到${bin}`;
  fillDialog(`要刪除這 ${basket.size} 項嗎？共 ${formatSize(basketSize())}`,
    [...basket.values()].map((n) => `${formatSize(n.size)}　${n.path}`).join('\n'),
    `移到${bin}：可以救回來，但要清空${bin}才會多出空間。\n永久刪除：馬上多出空間，但救不回來。`, ['no', 'erase', 'recycle']);
  $('no').focus();
}

async function run(permanent) {
  working = true;
  fillDialog('正在刪除…', '', '請等一下，不要關掉視窗。', []);
  let r;
  try {
    r = await disk.remove([...basket.keys()], permanent, view.id);
  } catch (e) {
    tell('刪除時出錯了', `${messageOf(e)}\n請重新掃描，看看實際狀況。`);
    return;
  } finally {
    working = false;
  }
  if (!r) { tell('還不能刪除', '另一個刪除還沒做完，請等一下再試。'); return; }
  basket.clear();
  render(r.view, false);
  if (r.problemCount) tell(`有 ${r.problemCount.toLocaleString()} 個東西沒刪掉`, r.problems.join('\n'));
  else $('dialog').close();
}

// ---- Wiring ----

$('choose').onclick = async () => { const p = await disk.chooseFolder(); if (p) startScan(p); };
$('forgetSpeed').onclick = () => { localStorage.removeItem(SPEED); $('forgetSpeed').hidden = true; };
$('speedNormal').onclick = () => $('speed').close('normal');
$('speedAdmin').onclick = () => $('speed').close('admin');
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
  $('erase').textContent = '救不回來喔，確定永久刪除？';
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
  if ($('dialog').open || $('speed').open || $('result').hidden) return;
  if (e.key === 'Escape' && !$('menu').hidden) $('menu').hidden = true;
  else if (e.key === 'Escape' || e.key === 'Backspace') goUp();
});

disk.onProgress(showProgress);
disk.platform().then((p) => {
  mac = p === 'darwin';
  separator = p === 'win32' ? '\\' : '/';
  if (mac) $('trash').textContent = '打開垃圾桶';
  showHome();
});
