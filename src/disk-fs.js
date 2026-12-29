// Electron's normal `fs` treats .asar archives as folders. A disk tool must see and delete
// them as plain files, so it uses the unpatched module. Plain Node (tests) has no such module.
let fs;
try { fs = require('original-fs'); } catch { fs = require('fs'); }
module.exports = fs;
