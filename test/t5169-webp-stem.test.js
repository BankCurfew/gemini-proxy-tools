#!/usr/bin/env node
// T5169 (gemini-proxy-tools#95, admin 8 Dec): ChatGPT stores image Sources as .webp, so `x.png` lands as `x.webp` and
// project-files add said "refused, no answer in 90 s" for files that were in the project.
//   landedAs: exact name, or png/jpg/jpeg → same stem .webp; anything else = not landed (negative controls)
//   addFiles with a fake page whose POST /projects/<gid>/files answers `x.webp` for an upload of `x.png` → added
//   reconcile: the project list is the verdict (late landing = added, unlisted = refused)
//   node test/t5169-webp-stem.test.js
'use strict';
const P = require('../scripts/poster-projects');
const results = [];
const check = (name, ok, detail) => { results.push(ok); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`); };

// ── landedAs ──
const S = (...n) => new Set(n);
check('exact name', P.landedAs('a.pdf', S('a.pdf')) === 'a.pdf');
check('x.png stored as x.webp → landed', P.landedAs('lambo-style-sheet-v2.1.png', S('lambo-style-sheet-v2.1.webp')) === 'lambo-style-sheet-v2.1.webp');
check('x.JPG / x.jpeg → x.webp', P.landedAs('p.JPG', S('p.webp')) === 'p.webp' && P.landedAs('q.jpeg', S('q.webp')) === 'q.webp');
check('negative: unrelated name → not landed', P.landedAs('x.png', S('y.webp', 'x2.webp')) === null);
check('negative: x.pdf does not match x.webp (only images convert)', P.landedAs('x.pdf', S('x.webp')) === null);
check('negative: stem must be whole (fc-ci-book-v3-p-01.png ≠ fc-ci-book-v3-p-011.webp)', P.landedAs('fc-ci-book-v3-p-01.png', S('fc-ci-book-v3-p-011.webp')) === null);

// ── reconcile ──
let v = P.reconcile(['a.png', 'b.pdf', 'c.png'], S('a.webp', 'b.pdf'));
check('reconcile: landed under webp + exact = added, unlisted = notListed',
  JSON.stringify(v) === JSON.stringify({ added: ['a.png → a.webp', 'b.pdf'], notListed: ['c.png'] }), JSON.stringify(v));

// ── addFiles through a fake page (one batch, the response names the webp) ──
function fakePage(gid, answer) {
  const handlers = new Set(); let url = '';
  const res = (u, status, body) => ({ url: () => u, status: () => status, request: () => ({ method: () => 'POST', postData: () => JSON.stringify(body) }) });
  return {
    on: (_e, f) => handlers.add(f), off: (_e, f) => handlers.delete(f),
    goto: async (u) => { url = u; }, url: () => url,
    $$: async () => [{ evaluate: async () => '', uploadFile: async (f) => {
      const n = require('path').basename(f);
      setTimeout(() => { for (const h of handlers) h(res(`https://chatgpt.com/backend-api/projects/${gid}/files`, 200, { files: [{ name: answer(n) }] })); }, 50);
    } }],
  };
}
(async () => {
  const gid = 'g-p-6af92d70e3388191bd839e95b113ead5';
  const t0 = Date.now();
  const r = await P.addFiles(fakePage(gid, (n) => n.replace(/\.png$/, '.webp')), gid, [['/tmp/x.png', '/tmp/y.pdf']], async (_p, f) => f);
  check('addFiles: x.png answered as x.webp → added, not "no answer in 90 s"',
    JSON.stringify(r) === JSON.stringify({ added: ['x.png', 'y.pdf'], refused: [] }) && Date.now() - t0 < 30000, `${JSON.stringify(r)} in ${Date.now() - t0} ms`);
  const bad = results.filter((x) => !x).length;
  console.log(`== ${results.length - bad} PASS · ${bad} FAIL`);
  process.exit(bad ? 1 : 0);
})();
