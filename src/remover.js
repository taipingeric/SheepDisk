const path = require('path');
const fs = require('./disk-fs').promises;

const REASONS = {
  EBUSY: '正在使用中', EPERM: '沒有權限或正在使用中', EACCES: '沒有權限', ENOTEMPTY: '裡面還有東西',
};
const OTHER_DISK = '這裡接著另一個硬碟或網路資料夾，沒有刪。';
const explain = (e) => REASONS[e.code] || e.message;

/** True only when the system says the path does not exist, not when access fails. */
async function isGone(p) {
  try { await fs.lstat(p); return false; } catch (e) { return e.code === 'ENOENT'; }
}

/** Deletes for good, but never crosses into another disk mounted inside. Keeps going after a failure. Links are removed without touching their target. */
async function erase(p, problems, dev) {
  try {
    const st = await fs.lstat(p);
    if (st.dev !== dev) { problems.push(`${p}：${OTHER_DISK}`); return; }
    if (st.isDirectory()) {
      const before = problems.length;
      for (const name of await fs.readdir(p)) await erase(path.join(p, name), problems, dev);
      if (problems.length === before) await fs.rmdir(p);
      return;
    }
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
    if (e.code !== 'ENOENT') problems.push(`${p}：${explain(e)}`);
  }
}

/** `trash` moves one path to the recycle bin. Returns the list of problems; empty means success. */
async function remove(p, { permanent, check, trash }) {
  const problems = [];
  const reason = check(p);
  if (reason) return [`${p}：${reason}`];
  let dev;
  try {
    dev = (await fs.lstat(p)).dev;
    if (dev !== (await fs.lstat(path.dirname(p))).dev) return [`${p}：${OTHER_DISK}`];
  } catch (e) {
    return e.code === 'ENOENT' ? [] : [`${p}：${explain(e)}`];
  }
  if (permanent) {
    await erase(p, problems, dev);
    return problems;
  }
  // The Windows shell drops trailing dots and spaces, so "a." would remove its neighbour "a".
  if (process.platform === 'win32' && p.split('\\').some((s) => /[. ]$/.test(s))) {
    return [`${p}：名稱結尾特殊，資源回收筒不支援。`];
  }
  try { await trash(p); } catch (e) { problems.push(`${p}：放不進資源回收筒（${e.message}）`); }
  return problems;
}

module.exports = { remove, isGone };
