#!/usr/bin/env node
// T5321 (designer 13 Dec 08:1x + 09:4x, mascot chat 6ac4eda0, slot L4): "🚫 attach: 0/1 uploads finished after 60s · no upload
// request left the page". Read-only probe (Dev-Oracle tools/t5321/forms-probe-brand.txt): the brand chat renders 2 composer
// forms, form 0 hidden (0x0) and holding the first-match input, form 1 visible; a fresh chat has 1 form. attachFiles must give
// the file to the visible form's input.
//   A. hidden form first, visible second (the brand chat today) → uploads through the visible one → true
//   B. control: one visible form (fresh chat) → true
//   C. nothing measurable (every form 0x0) → old first-match pick (image/* first) is kept
//   node test/t5321-visible-composer.test.js
'use strict';
process.env.POSTER_COMPOSER_WAIT_MS = '1000';
process.env.POSTER_ATTACH_WAIT_MS = '1500';
process.env.POSTER_RENDER_DIR = require('fs').mkdtempSync(require('path').join(require('os').tmpdir(), 't5321-vc-'));
process.argv.push('--brand', 'iagencyaia');
const { attachFiles, composerFileInput } = require('../scripts/poster.js');
const results = []; const check = (n, ok, d) => { results.push(ok); console.log(`${ok ? 'PASS' : 'FAIL'} ${n}${d ? ' — ' + d : ''}`); };
const quiet = async (fn) => { const orig = console.error; let err = ''; console.error = (...a) => { err += a.join(' ') + '\n'; }; try { return { r: await fn(), err }; } finally { console.error = orig; } };

const LEGS = [['POST', 'https://chatgpt.com/backend-api/files', 200], ['PUT', 'https://cdn.example/files/00000000-aaaa/raw', 201],
  ['POST', 'https://chatgpt.com/backend-api/files/process_upload_stream', 200]];

// inputs in DOM order: { name, vis (its form has a size), accept }; only a visible form's input uploads (as in the probe)
function fakePage(inputs) {
  const h = { request: [], response: [] }; const used = [];
  const emit = (ev, x) => h[ev].forEach((f) => f(x));
  const els = inputs.map((d) => ({
    name: d.name,
    evaluate: async (fn) => fn({ getAttribute: (a) => (a === 'accept' ? d.accept : null),
      closest: () => ({ getBoundingClientRect: () => (d.vis ? { width: 456, height: 154 } : { width: 0, height: 0 }) }) }),
    uploadFile: async () => {
      used.push(d.name);
      if (!d.vis) return;
      for (const [method, url, status] of LEGS) {
        const q = { method: () => method, url: () => url };
        emit('request', q); emit('response', { url: () => url, status: () => status, request: () => q });
      }
    },
  }));
  const firstMatch = els.find((e, i) => inputs[i].accept === 'image/*') || els[0];
  return {
    used, waitForSelector: async () => els[0], $: async () => firstMatch, $$: async () => els,
    on: (ev, f) => h[ev] && h[ev].push(f), off: (ev, f) => { if (h[ev]) h[ev] = h[ev].filter((g) => g !== f); },
    evaluate: async (fn) => (/visibilityState/.test(fn.toString()) ? 'visible' : false),
  };
}
const FORM = (tag, vis) => [{ name: `${tag}-img`, vis, accept: 'image/*' }, { name: `${tag}-vid`, vis, accept: 'image/*,video/*' },
  { name: `${tag}-imgm`, vis, accept: 'image/*' }, { name: `${tag}-any`, vis, accept: null }];

(async () => {
  const pa = fakePage([...FORM('hidden', false), ...FORM('shown', true)]);
  const a = await quiet(() => attachFiles(pa, ['/x/final-ep18-916.png']));
  check('A brand chat (hidden form first) → true', a.r === true, a.err.trim().slice(0, 160));
  check('A uploaded through the visible form only', pa.used.join(',') === 'shown-img', pa.used.join(','));
  const pb = fakePage(FORM('shown', true));
  const b = await quiet(() => attachFiles(pb, ['/x/final-ep18-916.png']));
  check('B control: one visible form → true', b.r === true && pb.used.join(',') === 'shown-img', pb.used.join(','));
  const pc = fakePage([{ name: 'h-any', vis: false, accept: null }, ...FORM('h2', false)]);
  const c = await composerFileInput(pc);
  check('C nothing measurable → first image/* input (old pick)', c && c.name === 'h2-img', c && c.name);
  const pass = results.filter(Boolean).length; console.log(`T5321-visible-composer ${pass}/${results.length} ${pass === results.length ? 'PASS' : 'FAIL'}`);
  process.exit(pass === results.length ? 0 : 1);
})().catch((e) => { console.error('ERROR', e); process.exit(2); });
