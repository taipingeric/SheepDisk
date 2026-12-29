const path = require('path');
const fs = require('./disk-fs').promises;
const { t } = require('./i18n');

const REASONS = {
  EBUSY: 'inUse', EPERM: 'noAccessOrInUse', EACCES: 'noAccess', ENOTEMPTY: 'notEmpty', EXDEV: 'otherDisk',
};
const explain = (e) => (REASONS[e.code] ? t(REASONS[e.code]) : e.message || e.code);
const problem = (p, reason) => t('problem', { path: p, reason });

/** True only when the system says the path does not exist, not when access fails. */
async function isGone(p) {
  try { await fs.lstat(p); return false; } catch (e) { return e.code === 'ENOENT'; }
}

const AT_ONCE = 8;

/** Runs `fn` for every item, several at a time over the whole job. True when all of them returned true. */
async function every(items, job, fn) {
  let all = true;
  const waiting = [];
  for (const item of items) {
    const one = fn(item).then((ok) => { all = all && ok; });
    if (job.free > 0) {
      job.free--;
      waiting.push(one.finally(() => { job.free++; }));
    } else await one;
  }
  await Promise.all(waiting);
  return all;
}

async function unlink(p) {
  try {
    await fs.unlink(p);
  } catch (e) {
    // Windows refuses to delete read-only files until the flag is cleared.
    if (process.platform !== 'win32' || e.code !== 'EPERM') throw e;
    const st = await fs.lstat(p);
    if (st.isSymbolicLink()) throw e;
    await fs.chmod(p, 0o666);
    try { await fs.unlink(p); } catch (again) {
      await fs.chmod(p, st.mode).catch(() => {});
      throw again;
    }
  }
}

/**
 * Deletes for good, but never crosses into another disk mounted inside. Keeps going after a failure.
 * Links are removed without touching their target. Returns whether `p` is gone.
 */
async function erase(p, job, isFile = false) {
  if (job.signal.stopped) return false;
  try {
    // Only a plain file is safe to delete unseen: a link may be the place where another disk is mounted.
    const st = isFile ? null : await fs.lstat(p);
    if (st && st.dev !== job.dev) { job.problems.push(problem(p, t('otherDisk'))); return false; }
    if (st && st.isDirectory()) {
      const inside = await fs.readdir(p, { withFileTypes: true });
      if (!await every(inside, job, (e) => erase(path.join(p, e.name), job, e.isFile()))) return false;
      await fs.rmdir(p);
      return true;
    }
    job.onFile(p);
    await unlink(p);
    return true;
  } catch (e) {
    if (e.code === 'ENOENT') return true;
    job.problems.push(problem(p, explain(e)));
    return false;
  }
}

/**
 * `trash` moves one path to the recycle bin, a folder in one piece. `onFile` hears of every file that is erased.
 * `takeAway` may take a folder to delete it in the background, and returns whether it did.
 * `eraseFolder` is a faster way to delete a folder; when it fails, the slow way goes on with the rest.
 * Setting `signal.stopped` ends an erase after the files in hand.
 * Returns the list of problems; empty means success.
 */
async function remove(p, { permanent, check, trash, onFile = () => {}, signal = {}, takeAway = null, eraseFolder = null, atOnce = AT_ONCE }) {
  const problems = [];
  const reason = check(p);
  if (reason) return [problem(p, t(reason))];
  let dev;
  let isFolder;
  try {
    const st = await fs.lstat(p);
    dev = st.dev;
    isFolder = st.isDirectory();
    if (dev !== (await fs.lstat(path.dirname(p))).dev) return [problem(p, t('otherDisk'))];
  } catch (e) {
    return e.code === 'ENOENT' ? [] : [problem(p, explain(e))];
  }
  if (permanent) {
    if (isFolder && takeAway && await takeAway(p)) return [];
    if (isFolder && eraseFolder) {
      try { return (await eraseFolder(p, { onFile, signal })).map((x) => problem(x.path, explain(x))); } catch (e) { console.warn('native erase failed:', e.message); }
      if (signal.stopped) return [];
    }
    await erase(p, { problems, dev, onFile, signal, free: atOnce });
    return problems;
  }
  // The Windows shell drops trailing dots and spaces, so "a." would remove its neighbour "a".
  if (process.platform === 'win32' && p.split('\\').some((s) => /[. ]$/.test(s))) {
    return [problem(p, t('oddName'))];
  }
  try { await trash(p); } catch (e) { problems.push(problem(p, t('binFailed', { reason: e.message }))); }
  return problems;
}

module.exports = { remove, isGone, explain, problem };
