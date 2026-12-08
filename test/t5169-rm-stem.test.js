#!/usr/bin/env node
// T5169 #95 round 2 (admin held 8 Dec 11:0x on 2 gaps):
//   G1 planAdd: x.png when the project holds x.webp = "already in the project" (it would land as a 2nd x.webp)
//   G2 removeFiles: admin's `remove fc-ci-book-v3-p-02.webp` = removed 0/1 with no reason. A fake page shows the 3 ways the
//      old code drops a real delete: the row renders after the 4 s open wait · the DELETE answers 204 · and the cmd printed
//      "still in the project" before the failure reasons, so the reason never reached the log.
//   node test/t5169-rm-stem.test.js
'use strict';
const fs = require('fs'); const os = require('os'); const path = require('path');
const P = require('../scripts/poster-projects');
const results = [];
const check = (name, ok, detail) => { results.push(ok); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`); };

// ── G1 planAdd stem rule ──
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 't5169-'));
const f = (n) => { const p = path.join(dir, n); fs.writeFileSync(p, 'x'); return p; };
let p = P.planAdd(['fc-ci-book-v3-p-02.webp', 'a.md'], 20, [f('fc-ci-book-v3-p-02.png')]);
check('G1 x.png vs listed x.webp = refused as already', !p.ok && /already in the project/.test(p.reason) && /fc-ci-book-v3-p-02\.webp/.test(p.reason), p.reason);
p = P.planAdd(['a.md'], 20, [f('fc-ci-book-v3-p-02.png')]);
check('G1 negative: x.png with no x.webp listed = ok (admin step 2 after remove)', p.ok, p.reason);
p = P.planAdd(['x.webp'], 20, [f('x.pdf')]);
check('G1 negative: x.pdf vs x.webp = ok (only images convert)', p.ok, p.reason);
p = P.planAdd(['a.md'], 20, [f('a.md')]);
check('G1 exact name still refused', !p.ok && /already in the project: a\.md/.test(p.reason), p.reason);

// ── G2 removeFiles through a fake page ──
// rowsAfterMs: the Sources rows appear this long after the page opens · delStatus: what DELETE answers
function fakePage(gid, files, { rowsAfterMs = 0, delStatus = 200 } = {}) {
  const handlers = new Set(); let url = ''; let openedAt = 0; let menuFor = null; const sent = [];
  const rowsUp = () => Date.now() - openedAt >= rowsAfterMs;
  const button = (label, onClick) => ({ getAttribute: (a) => (a === 'aria-label' ? label : null), click: onClick });
  const handle = (el) => ({ evaluate: async (fn, ...a) => fn(el, ...a), click: async () => el && el.click() });
  const page = {
    sent,
    on: (_e, fn) => handlers.add(fn), off: (_e, fn) => handlers.delete(fn),
    goto: async (u) => { url = u; openedAt = Date.now(); }, url: () => url,
    evaluateHandle: async (fn, arg) => {
      const doc = { querySelectorAll: () => (rowsUp() ? files.map((x) => button(`Actions for ${x.name}`, () => { menuFor = x; })) : []) };
      global.document = doc; try { return handle(fn(arg)); } finally { delete global.document; }
    },
    $$: async (sel) => (sel === '[role="menuitem"]' && menuFor ? [{ evaluate: async () => 'Delete', click: async () => {
      const x = menuFor; menuFor = null; sent.push(x.file_id);
      setTimeout(() => { for (const h of handlers) h({ url: () => `https://chatgpt.com/backend-api/projects/${gid}/files/${x.file_id}`, status: () => delStatus, request: () => ({ method: () => 'DELETE' }) }); }, 50);
    } }] : []),
    keyboard: { press: async () => {} },
  };
  return page;
}
const GID = 'g-p-0123456789abcdef0123456789abcdef';
const FILES = [{ name: 'fc-ci-book-v3-p-02.webp', file_id: 'file_00000000000000000000000002' }, { name: 'a.md', file_id: 'file_00000000000000000000000001' }];
(async () => {
  let pg = fakePage(GID, FILES);
  let r = await P.removeFiles(pg, GID, [FILES[0]]);
  check('G2 control: rows up at once + DELETE 200 = removed', r.removed.length === 1 && !r.failed.length, JSON.stringify(r));
  pg = fakePage(GID, FILES, { rowsAfterMs: 6000 });
  r = await P.removeFiles(pg, GID, [FILES[0]]);
  check('G2 row renders 2 s after the open wait = still removed', r.removed.length === 1 && pg.sent.length === 1, JSON.stringify(r));
  pg = fakePage(GID, FILES, { delStatus: 204 });
  r = await P.removeFiles(pg, GID, [FILES[0]]);
  check('G2 DELETE 204 = removed', r.removed.length === 1, JSON.stringify(r));
  pg = fakePage(GID, FILES, { delStatus: 500 });
  r = await P.removeFiles(pg, GID, [FILES[0]]);
  check('G2 negative: DELETE 500 = failed with the status', r.removed.length === 0 && /HTTP 500/.test(r.failed.join()), JSON.stringify(r));
  pg = fakePage(GID, [FILES[1]]);
  r = await P.removeFiles(pg, GID, [FILES[0]]);
  check('G2 negative: row never renders = failed, nothing sent', r.removed.length === 0 && pg.sent.length === 0 && /row not on the Sources page/.test(r.failed.join()), JSON.stringify(r));

  // the cmd prints the failure reasons even when the file is still listed
  const src = fs.readFileSync(path.join(__dirname, '../scripts/poster-projects.js'), 'utf8');
  const tail = src.slice(src.indexOf('const plan = planRemove(cur.files, a.rest);'));
  const line = tail.split('\n').find((l) => l.includes('still in the project after remove')) || '';
  check('G2 cmd: the "still in the project" refusal carries each file\'s failure reason', /r\.failed\.find/.test(line), line.trim().slice(0, 120));

  fs.rmSync(dir, { recursive: true, force: true });
  const bad = results.filter((x) => !x).length;
  console.log(`\n${results.length - bad}/${results.length} passed`);
  process.exit(bad ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
