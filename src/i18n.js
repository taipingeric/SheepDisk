// The language of the app. Texts are in src/locales, one file per language.
const fs = require('fs');
const path = require('path');
const { makeT, RTL } = require('./ui/text');

const NAMES = {
  en: 'English', 'zh-TW': '繁體中文', 'zh-CN': '简体中文', hi: 'हिन्दी', es: 'Español', ar: 'العربية', fr: 'Français',
  bn: 'বাংলা', pt: 'Português', id: 'Bahasa Indonesia', ur: 'اردو', ru: 'Русский', de: 'Deutsch', ja: '日本語',
  pcm: 'Naijá', mr: 'मराठी', vi: 'Tiếng Việt', te: 'తెలుగు', sw: 'Kiswahili', ha: 'Hausa', tr: 'Türkçe',
};

/** The language for a list of system languages, best first, like ['zh-Hant-TW', 'en-US']. */
function match(wanted) {
  for (const w of wanted) {
    const l = w.toLowerCase().replace(/_/g, '-');
    if (/^zh\b/.test(l)) return /hant|-(tw|hk|mo)\b/.test(l) && !/hans/.test(l) ? 'zh-TW' : 'zh-CN';
    const main = l.split('-')[0].replace(/^in$/, 'id');
    if (NAMES[main]) return main;
  }
  return 'en';
}

function load(language) {
  const texts = JSON.parse(fs.readFileSync(path.join(__dirname, 'locales', `${language}.json`), 'utf8'));
  return { ...texts, bin: process.platform === 'darwin' ? texts.binMac : texts.binWindows };
}

let file = null;
let system = 'en';
let chosen = null; // null follows the system
let texts = null;
let translate = null;

function use(language) {
  chosen = language;
  texts = load(chosen || system);
  translate = makeT(texts, chosen || system);
}

/** Reads the remembered choice. `asked` is false until the user has made one. */
let asked = false;
function start(settingsFile, wanted) {
  file = settingsFile;
  system = match(wanted);
  let saved;
  try { saved = JSON.parse(fs.readFileSync(file, 'utf8')).language; } catch { /* first start */ }
  asked = saved === null || !!NAMES[saved];
  use(NAMES[saved] ? saved : null);
}

function choose(language) {
  use(NAMES[language] ? language : null);
  asked = true;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ language: chosen }));
}

const t = (key, values) => {
  if (!translate) use(null);
  return translate(key, values);
};

/** What the window needs to show itself in a language, by default the current one. */
function forWindow(language) {
  const l = NAMES[language] ? language : chosen || system;
  return { language: l, rtl: RTL.includes(l), texts: load(l), names: NAMES, chosen, system, asked };
}

module.exports = { NAMES, match, load, start, choose, t, forWindow };
