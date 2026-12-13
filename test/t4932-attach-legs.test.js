#!/usr/bin/env node
// T4932 (designer 2 Dec 14:31/14:33/14:4x, mascot chat, slot L4): "🚫 attach: 0/2 uploads finished after 60s", 3 runs, then
// fine one file per call. Not reproducible 15:5x (fresh chat 2 files 8.1 s; the brand chat has 1 form / 4 inputs, selector
// picks the composer's). The bare count says nothing about WHERE it stalled. An upload is 3 legs: POST /backend-api/files
// (create) → PUT <cdn>/raw (bytes) → POST /backend-api/files/process_upload_stream. The failure line now names every leg
// seen for the file it stalled on, plus the tab's visibility (an occluded slot window throttles the renderer).
//   A. stall after create+PUT → message names both legs + "process_upload_stream: none" + visibility
//   B. no request at all → message says no upload request left the page (input did not take the file)
//   C. positive control: all three legs → true, no error
//   node test/t4932-attach-legs.test.js
'use strict';
process.env.POSTER_COMPOSER_WAIT_MS = '1000';
process.env.POSTER_ATTACH_WAIT_MS = '1500';
process.env.POSTER_RENDER_DIR = require('fs').mkdtempSync(require('path').join(require('os').tmpdir(), 't4932-al-'));
process.argv.push('--brand', 'iagencyaia');
const { attachFiles } = require('../scripts/poster.js');
const results = []; const check = (n, ok, d) => { results.push(ok); console.log(`${ok ? 'PASS' : 'FAIL'} ${n}${d ? ' — ' + d : ''}`); };
const capture = async (fn) => { const orig = console.error; let err = ''; console.error = (...a) => { err += a.join(' ') + '\n'; }; try { return { r: await fn(), err }; } finally { console.error = orig; } };

// A fake page: uploadFile fires the given legs as request+response events.
function fakePage(legs) {
  const h = { request: [], response: [] };
  const emit = (ev, x) => h[ev].forEach((f) => f(x));
  const req = (method, url) => ({ method: () => method, url: () => url });
  const input = { evaluate: async () => ({ vis: true, img: true }), uploadFile: async () => {   // T5321: composerFileInput reads the form's size
    for (const [method, url, status] of legs) {
      const q = req(method, url);
      emit('request', q);
      if (status) emit('response', { url: () => url, status: () => status, request: () => q });
    }
  } };
  return {
    waitForSelector: async () => input, $: async () => input, $$: async () => [input],
    on: (ev, f) => h[ev] && h[ev].push(f), off: (ev, f) => { if (h[ev]) h[ev] = h[ev].filter((g) => g !== f); },
    evaluate: async (fn) => { const s = fn.toString(); if (/visibilityState/.test(s)) return 'hidden'; return false; },
  };
}
const CREATE = ['POST', 'https://chatgpt.com/backend-api/files', 200];
const PUT = ['PUT', 'https://cdn.example/files/00000000-aaaa/raw', 201];
const PROC = ['POST', 'https://chatgpt.com/backend-api/files/process_upload_stream', 200];

(async () => {
  const a = await capture(() => attachFiles(fakePage([CREATE, PUT]), ['/x/scene.png', '/x/sheet.jpg']));
  check('A stall after PUT → false', a.r === false);
  check('A names the count', /0\/2 uploads finished/.test(a.err), a.err.trim().split('\n')[0].slice(0, 120));
  check('A names the legs seen for scene.png', /scene\.png/.test(a.err) && /files 200/.test(a.err) && /PUT 201/.test(a.err) && /process_upload_stream: none/.test(a.err), a.err.trim().slice(0, 300));
  check('A names tab visibility', /visibility=hidden/.test(a.err));
  const b = await capture(() => attachFiles(fakePage([]), ['/x/scene.png']));
  check('B nothing left the page → says so', b.r === false && /no upload request left the page/.test(b.err), b.err.trim().slice(0, 200));
  const c = await capture(() => attachFiles(fakePage([CREATE, PUT, PROC]), ['/x/scene.png']));
  check('C control: all 3 legs → true, no error', c.r === true && !c.err.trim(), c.err.trim().slice(0, 120));
  const pass = results.filter(Boolean).length; console.log(`T4932-attach-legs ${pass}/${results.length} ${pass === results.length ? 'PASS' : 'FAIL'}`);
  process.exit(pass === results.length ? 0 : 1);
})().catch((e) => { console.error('ERROR', e); process.exit(2); });
