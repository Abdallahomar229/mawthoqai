'use strict';
const fs = require('fs');
const path = require('path');
const cache = new Map();
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
function tpl(name) {
  if (!cache.has(name) || process.env.NODE_ENV !== 'production') cache.set(name, fs.readFileSync(path.join(__dirname, '..', 'views', name + '.html'), 'utf8'));
  return cache.get(name);
}
function render(name, vars = {}) {
  return tpl(name)
    .replace(/\{\{\{(\w+)\}\}\}/g, (_, k) => (vars[k] == null ? '' : String(vars[k])))
    .replace(/\{\{(\w+)\}\}/g, (_, k) => esc(vars[k]));
}
module.exports = { render, esc };
