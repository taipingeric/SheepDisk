// Deletes folders for good in the background. A folder is first renamed, which takes no time however
// much is in it, and then emptied by the native program. A list on disk makes sure that a renamed folder
// is never forgotten: after a crash, the next start asks the user whether to go on.
const { spawn } = require('child_process');
const crypto = require('crypto');
const path = require('path');
const fs = require('./disk-fs');
const { program } = require('./native-scan');
const { scan } = require('./scanner');

const ASIDE = /^\.sheepdisk-[0-9a-f]{16}$/;
const THREADS = 8;

/**
 * Empties and removes a folder with the native program.
 * Resolves to [{ code, path }] for everything that stays. Rejects when the program does not work.
 * `signal.kill` ends it early. Then the rest of the folder stays.
 */
function eraseNative(folder, { onFile = () => {}, signal = {}, threads = THREADS } = {}) {
  return new Promise((resolve, reject) => {
    const left = [];
    let finished = false;
    let rest = Buffer.alloc(0);
    const child = spawn(program, ['--erase', folder, String(threads)], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    signal.kill = () => child.kill();
    child.on('error', reject);
    child.stdout.on('data', (chunk) => {
      rest = Buffer.concat([rest, chunk]);
      let from = 0;
      for (let to = rest.indexOf(0, from); to >= 0; to = rest.indexOf(0, from)) {
        const item = rest.toString('utf8', from, to);
        from = to + 1;
        if (item === 'D') { finished = true; continue; }
        const space = item.indexOf(' ');
        const word = item.slice(1, space);
        const p = item.slice(space + 1).replace(/^\\\\\?\\(UNC(?=\\))?/, (_all, unc) => (unc ? '\\' : ''));
        if (item[0] === 'P') onFile(p, Number(word)); else left.push({ code: word, path: p });
      }
      rest = rest.subarray(from);
    });
    child.on('close', (code) => {
      signal.kill = null;
      if (finished || signal.stopped) resolve(left);
      else reject(new Error(`the eraser stopped with code ${code}`));
    });
  });
}

const FIRST_FILES = 100;

async function firstFiles(folder, found = []) {
  for (const e of await fs.promises.readdir(folder, { withFileTypes: true }).catch(() => [])) {
    if (found.length >= FIRST_FILES) break;
    const p = path.join(folder, e.name);
    if (e.isDirectory()) await firstFiles(p, found); else found.push(p);
  }
  return found;
}

const exists = (p) => fs.promises.lstat(p).then(() => true, (e) => e.code !== 'ENOENT');

/** `list` is the file with the folders in work. `onChange` hears of progress, `onProblems` of [{ code, path }] at the end. */
class Eraser {
  constructor({ list, onChange = () => {}, onProblems = () => {} }) {
    Object.assign(this, { list, onChange, onProblems, planned: new Set(), unfinished: [], away: [], waiting: [], now: null, before: 0, total: 0, done: 0, idle: Promise.resolve() });
  }

  get busy() { return !!this.now; }

  save() {
    const all = [...(this.now ? [this.now] : []), ...this.waiting, ...this.planned, ...this.unfinished, ...this.away].map(({ from, to, files }) => ({ from, to, files }));
    fs.mkdirSync(path.dirname(this.list), { recursive: true });
    fs.writeFileSync(`${this.list}.new`, JSON.stringify(all));
    fs.renameSync(`${this.list}.new`, this.list);
  }

  /** Like save(), for when an old list does no harm: entries without a folder are skipped later. */
  update() { try { this.save(); } catch (e) { console.warn('list of folders to delete:', e.message); } }

  /** Finds what an earlier run of the app left behind. It stays as it is until the user decides. */
  load() {
    let all = [];
    try { all = JSON.parse(fs.readFileSync(this.list, 'utf8')); } catch { /* nothing */ }
    if (!Array.isArray(all)) return;
    // Whatever the file says, only folders with our own kind of name are ever touched.
    const ours = all.filter((e) => e && typeof e.from === 'string' && typeof e.to === 'string' && ASIDE.test(path.basename(e.to)) && path.dirname(e.from) === path.dirname(e.to))
      .map((e) => ({ from: e.from, to: e.to, files: Number(e.files) || 0 }));
    this.unfinished = ours.filter((e) => { try { return fs.lstatSync(e.to).isDirectory(); } catch { return false; } });
    // On a disk that is not connected now. Ask when it is back.
    this.away = ours.filter((e) => !fs.existsSync(path.dirname(e.to)));
  }

  /** Returns [{ folder, files, size, names }] with the old paths. `names` has the first files only. */
  async leftOver() {
    return Promise.all(this.unfinished.map(async (e) => {
      const { tree } = await scan(e.to).done;
      e.files = tree.files;
      return { folder: e.from, files: tree.files, size: tree.size, names: (await firstFiles(e.to)).map((p) => e.from + p.slice(e.to.length)) };
    }));
  }

  /** Goes on deleting, or gives everything its old name again. Returns names that had to be different. */
  async decide(goOn) {
    const all = this.unfinished;
    this.unfinished = [];
    if (goOn) { all.forEach((e) => this.add(e)); return []; }
    const names = [];
    const problems = [];
    for (const e of all) {
      const name = await this.giveBack(e, problems);
      if (name && name !== e.from) names.push(name);
    }
    this.update();
    if (problems.length) this.onProblems(problems, false);
    return names;
  }

  /** Takes a folder out of sight and deletes it in the background. False when it cannot be renamed, and then nothing happened. */
  async take(from, files) {
    if (!program) return false;
    const entry = { from, to: path.join(path.dirname(from), `.sheepdisk-${crypto.randomBytes(8).toString('hex')}`), files };
    this.planned.add(entry);
    try {
      this.save(); // first, so that a crash right after the rename does no harm
      await fs.promises.rename(from, entry.to);
    } catch {
      this.planned.delete(entry);
      this.update();
      return false;
    }
    this.planned.delete(entry);
    this.add(entry);
    return true;
  }

  add(entry) {
    this.waiting.push(entry);
    this.total += entry.files;
    if (!this.now) { this.now = this.waiting.shift(); this.idle = this.run(); }
    this.update();
  }

  async run() {
    const problems = [];
    this.signal = { stopped: false, kill: null };
    const timer = setInterval(() => this.onChange(this.state()), 200);
    this.onChange(this.state());
    while (this.now) {
      const e = this.now;
      if (!this.signal.stopped) {
        const onFile = (_p, count) => { this.done = this.before + Math.min(count, e.files); };
        try { problems.push(...(await eraseNative(e.to, { onFile, signal: this.signal })).map((x) => ({ ...x, path: e.from + x.path.slice(e.to.length) }))); } catch (error) {
          problems.push({ code: error.message, path: e.from });
        }
      }
      await this.giveBack(e, problems);
      this.done = this.before += e.files;
      this.now = this.waiting.shift() || null;
      this.update();
    }
    clearInterval(timer);
    const { stopped } = this.signal;
    this.before = this.done = this.total = 0;
    this.onChange(this.state());
    if (stopped || problems.length) this.onProblems(problems, stopped);
  }

  /** What could not be deleted gets its old name again, so that the user finds it. */
  async giveBack(e, problems) {
    if (!await exists(e.to)) return null;
    let name = e.from;
    for (let i = 2; await exists(name); i++) name = `${e.from} (${i})`;
    try { await fs.promises.rename(e.to, name); return name; } catch (error) { problems.push({ code: error.message, path: e.to }); return null; }
  }

  stop() {
    if (!this.now) return;
    this.signal.stopped = true;
    if (this.signal.kill) this.signal.kill();
  }

  state() { return { active: !!this.now, done: this.done, total: this.total }; }
}

module.exports = { Eraser, eraseNative };
