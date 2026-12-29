// Fills in a text from src/locales. The window loads this as a script, the main process as a module.
// `{name}` is a value. `{n|file|files}` is a number followed by the word that fits it.
// A name without a value is another text, such as the name of a button.
const RTL = ['ar', 'ur'];

function makeT(texts, language) {
  const rtl = RTL.includes(language);
  const number = new Intl.NumberFormat(`${language}-u-nu-latn`);
  const show = (v) => {
    if (typeof v === 'number') return number.format(v);
    return rtl ? `\u2068${v}\u2069` : v; // keeps a path or a size in one piece within text from right to left
  };
  return function t(key, values = {}) {
    return texts[key].replace(/\{(\w+)(?:\|([^|}]*)\|([^}]*))?\}/g, (_all, name, one, many) => {
      const v = values[name] ?? texts[name];
      return one === undefined ? show(v) : `${show(v)} ${v === 1 ? one : many}`;
    });
  };
}

if (typeof module !== 'undefined') module.exports = { makeT, RTL };
