// Shows what is in a file. macOS has Quick Look, so this is for the other systems.
const { app, nativeImage, protocol } = require('electron');
const path = require('path');
const { Readable } = require('stream');
const fs = require('./disk-fs');

const TYPES = {
  image: { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', jfif: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif', bmp: 'image/bmp', ico: 'image/x-icon', svg: 'image/svg+xml' },
  video: { mp4: 'video/mp4', m4v: 'video/mp4', mov: 'video/mp4', webm: 'video/webm', mkv: 'video/x-matroska' },
  audio: { mp3: 'audio/mpeg', m4a: 'audio/mp4', aac: 'audio/aac', wav: 'audio/wav', ogg: 'audio/ogg', oga: 'audio/ogg', opus: 'audio/ogg', flac: 'audio/flac' },
};
const TEXT_BYTES = 64 * 1024;
const OLD_ENCODINGS = { 'zh-TW': 'big5', 'zh-CN': 'gb18030', ja: 'shift_jis', ru: 'windows-1251' };

function typeOf(p) {
  const end = path.extname(p).slice(1).toLowerCase();
  for (const [kind, types] of Object.entries(TYPES)) if (Object.hasOwn(types, end)) return { kind, mime: types[end] };
  return null;
}

/** The first part of a text file, or null when it does not look like text. */
function readText(bytes, language) {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(bytes);
  if (bytes.includes(0)) return null;
  // `stream` accepts a character that is cut off at the end.
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes, { stream: true }); } catch { /* an older encoding */ }
  if (bytes.some((b) => b < 9 || (b > 13 && b < 32 && b !== 27))) return null;
  return new TextDecoder(OLD_ENCODINGS[language] || 'windows-1252').decode(bytes);
}

async function start(p) {
  const f = await fs.promises.open(p, 'r');
  try {
    const b = Buffer.alloc(TEXT_BYTES);
    return b.subarray(0, (await f.read(b, 0, TEXT_BYTES, 0)).bytesRead);
  } finally { await f.close(); }
}

/** The small picture that the system shows for a file, or its icon. */
async function picture(p) {
  try { return (await nativeImage.createThumbnailFromPath(p, { width: 480, height: 480 })).toDataURL(); } catch { /* none, or not on this system */ }
  try { return (await app.getFileIcon(p, { size: 'large' })).toDataURL(); } catch { return null; }
}

/** Returns { modified, kind, url | text }. `kind` is image, video, audio, text, picture or none. */
async function preview(p, id, language) {
  const st = await fs.promises.stat(p);
  const found = { modified: st.mtimeMs };
  if (st.isFile()) {
    const type = typeOf(p);
    if (type) return { ...found, kind: type.kind, url: `preview://file/${id}` };
    const text = readText(await start(p), language);
    if (text) return { ...found, kind: 'text', text };
  }
  const url = await picture(p);
  return { ...found, kind: url ? 'picture' : 'none', url };
}

/** The bytes from a header like "bytes=100-", or null when there are none to give. */
function range(header, size) {
  const m = /^bytes=(\d*)-(\d*)$/.exec(header || '');
  if (!m || (!m[1] && !m[2])) return { from: 0, to: size - 1, all: true };
  const from = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2]));
  const to = m[1] && m[2] ? Math.min(size - 1, Number(m[2])) : size - 1;
  return from > to ? null : { from, to, all: false };
}

/** The window asks for `preview://file/ID`, never for a path, so it can only read scanned files. */
function serve(pathOf) {
  protocol.handle('preview', async (request) => {
    const p = pathOf(Number(new URL(request.url).pathname.slice(1)));
    const type = p && typeOf(p);
    if (!type) return new Response(null, { status: 404 });
    try {
      const { size } = await fs.promises.stat(p);
      const r = range(request.headers.get('range'), size);
      if (!r) return new Response(null, { status: 416, headers: { 'content-range': `bytes */${size}` } });
      const headers = { 'content-type': type.mime, 'content-length': String(r.to - r.from + 1), 'accept-ranges': 'bytes', 'cache-control': 'no-store' };
      if (!r.all) headers['content-range'] = `bytes ${r.from}-${r.to}/${size}`;
      const body = size ? Readable.toWeb(fs.createReadStream(p, { start: r.from, end: r.to })) : null;
      return new Response(body, { status: r.all ? 200 : 206, headers });
    } catch { return new Response(null, { status: 404 }); }
  });
}

protocol.registerSchemesAsPrivileged([{ scheme: 'preview', privileges: { standard: true, secure: true, stream: true } }]);

module.exports = { preview, serve };
