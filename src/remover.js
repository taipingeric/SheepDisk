const path = require('path');
const fs = require('./disk-fs').promises;
const { t } = require('./i18n');

const REASONS = {
  EBUSY: 'inUse', EPERM: 'noAccessOrInUse', EACCES: 'noAccess', ENOTEMPTY: 'notEmpty',
};
const explain = (e) => (REASONS[e.code] ? t(REASONS[e.code]) : e.message);
const problem = (p, reason) => t('problem', { path: p, reason });

/** True only when the system says the path does not exist, not when access fails. */
async function isGone(p) {
  try { await fs.lstat(p); return false; } catch (e) { return e.code === 'ENOENT'; }
}

/** Deletes for good, but never crosses into another disk mounted inside. Keeps going after a failure. Links are removed without touching their target. */
async function erase(p, problems, dev, onFile) {
  try {
    const st = await fs.lstat(p);
    if (st.dev !== dev) { problems.push(problem(p, t('otherDisk'))); return; }
    if (st.isDirectory()) {
      const before = problems.length;
      for (const name of await fs.readdir(p)) await erase(path.join(p, name), problems, dev, onFile);
      if (problems.length === before) await fs.rmdir(p);
      return;
    }
    onFile(p);
    try {
      await fs.unlink(p);
    } catch (e) {
      // Windows refuses to delete read-only files until the flag is cleared.
      if (process.platform !== 'win32' || e.code !== 'EPERM' || st.isSymbolicLink()) throw e;
      await fs.chmod(p, 0o666);
      try { await fs.unlink(p); } catch (again) {
        await fs.chmod(p, st.mode).catch(() => {});
        throw again;
      }
    }
  } catch (e) {
    if (e.code !== 'ENOENT') problems.push(problem(p, explain(e)));
  }
}

/**
 * `trash` moves one path to the recycle bin, a folder in one piece. `onFile` hears of every file that is erased.
 * Returns the list of problems; empty means success.
 */
async function remove(p, { permanent, check, trash, onFile = () => {} }) {
  const problems = [];
  const reason = check(p);
  if (reason) return [problem(p, t(reason))];
  let dev;
  try {
    dev = (await fs.lstat(p)).dev;
    if (dev !== (await fs.lstat(path.dirname(p))).dev) return [problem(p, t('otherDisk'))];
  } catch (e) {
    return e.code === 'ENOENT' ? [] : [problem(p, explain(e))];
  }
  if (permanent) {
    await erase(p, problems, dev, onFile);
    return problems;
  }
  // The Windows shell drops trailing dots and spaces, so "a." would remove its neighbour "a".
  if (process.platform === 'win32' && p.split('\\').some((s) => /[. ]$/.test(s))) {
    return [problem(p, t('oddName'))];
  }
  try { await trash(p); } catch (e) { problems.push(problem(p, t('binFailed', { reason: e.message }))); }
  return problems;
}

module.exports = { remove, isGone };
