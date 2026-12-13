#!/usr/bin/env node
// T5322 (designer 13 Dec): `attach --clear` removes the staged chips of the VISIBLE composer and reads back 0. The mascot
// chat renders 2 forms (T5321), the hidden one mirrors the draft; chips carry a "Remove <file>" button (probe
// Dev-Oracle tools/t5321/chip-probe-run1.txt). The page's evaluate runs here against a fake document.
//   A. 2 chips staged (hidden form mirrors them) → both removed from the visible form, returns 0
//   B. nothing staged → no click, returns 0
//   C. a chip whose Remove does nothing → returns 1 (never claims clear)
//   D. no visible composer → returns -1
//   node test/t5322-attach-clear.test.js
'use strict';
process.env.POSTER_COMPOSER_WAIT_MS = '200';
process.env.POSTER_RENDER_DIR = require('fs').mkdtempSync(require('path').join(require('os').tmpdir(), 't5322-ac-'));
process.argv.push('--brand', 'iagencyaia');
const { clearAttachments } = require('../scripts/poster.js');
const results = []; const check = (n, ok, d) => { results.push(ok); console.log(`${ok ? 'PASS' : 'FAIL'} ${n}${d ? ' — ' + d : ''}`); };

function form(visible, files, stuck = false) {
  const clicked = [];
  const chips = files.map((f) => ({ label: `Remove ${f}`, getAttribute: (a) => (a === 'aria-label' ? `Remove ${f}` : null),
    click() { clicked.push(f); if (!stuck) chips.splice(chips.indexOf(this), 1); } }));
  return { clicked, chips,
    getBoundingClientRect: () => (visible ? { width: 456, height: 154 } : { width: 0, height: 0 }),
    querySelector: (sel) => (/Remove/.test(sel) ? chips[0] || null : null),
    querySelectorAll: (sel) => (/Remove/.test(sel) ? chips : []) };
}
function fakePage(forms) {
  return { waitForSelector: async () => null, evaluate: async (fn) => { global.document = { querySelectorAll: () => forms }; return fn(); } };
}
const quiet = async (fn) => { const o = console.log; console.log = () => {}; try { return await fn(); } finally { console.log = o; } };

(async () => {
  const hidden = form(false, ['final-ep18-916(1).webp', 'b.png']), shown = form(true, ['final-ep18-916(1).webp', 'b.png']);
  const a = await quiet(() => clearAttachments(fakePage([hidden, shown])));
  check('A 2 staged → 0 left', a === 0, String(a));
  check('A removed from the visible form only', shown.clicked.join(',') === 'final-ep18-916(1).webp,b.png' && hidden.clicked.length === 0, `shown ${shown.clicked} · hidden ${hidden.clicked}`);
  const empty = form(true, []);
  const b = await quiet(() => clearAttachments(fakePage([form(false, []), empty])));
  check('B nothing staged → 0, no click', b === 0 && empty.clicked.length === 0, String(b));
  const c = await quiet(() => clearAttachments(fakePage([form(true, ['x.png'], true)])));
  check('C Remove does nothing → 1 left (not clear)', c === 1, String(c));
  const d = await quiet(() => clearAttachments(fakePage([form(false, ['x.png'])])));
  check('D no visible composer → -1', d === -1, String(d));
  const pass = results.filter(Boolean).length; console.log(`T5322-attach-clear ${pass}/${results.length} ${pass === results.length ? 'PASS' : 'FAIL'}`);
  process.exit(pass === results.length ? 0 : 1);
})().catch((e) => { console.error('ERROR', e); process.exit(2); });
