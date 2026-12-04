// dot-gates.test.js — T5030 security §1/§3/§5 gates (node --test scripts/dot-gates.test.js).
// Canaries are BUILT AT RUN TIME (never a PII-shaped literal in this file: the pre-push scanner would block the repo,
// lesson T2982). The scan runs the REAL fleet scanner, so a canary that does not refuse = the gate is broken.
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const G = require('./dot-gates');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'dot-gates-'));
const cfg = {
  ...G.loadConfig(),
  state_dir: path.join(TMP, 'state'),
  user_roots: { 'dot-designer': [path.join(TMP, 'repos', 'Designer-Oracle', 'output'), path.join(TMP, 'scratch')] },
  allowed_users: ['dot-designer'],
  hourly_cap: 3,
};
const out = path.join(TMP, 'repos', 'Designer-Oracle', 'output');
fs.mkdirSync(out, { recursive: true });
fs.mkdirSync(path.join(TMP, 'scratch'), { recursive: true });
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 1)]);
const put = (rel, body) => { const f = path.join(out, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, body); return f; };

// synthetic canaries (checksum-valid ID shape, mobile shape, key shape) assembled from parts
function canaryId() {
  const d = [3, 1, 0, 0, 5, 0, 0, 7, 2, 4, 6, 8];
  const s = d.reduce((a, x, i) => a + x * (13 - i), 0);
  return d.join('') + String((11 - (s % 11)) % 10);
}
const canaryPhone = () => ['0', '8', '7', '6', '5', '4', '3', '2', '1', '9'].join('');
const canaryKey = () => ['s', 'k-', 'proj-', 'Zq', '8'.repeat(4), 'TfXk', 'Wm', '2'.repeat(3), 'LpVnRtYb'].join('');

test('scan: clean text passes through the real scanner', () => {
  const r = G.scan({ text: 'Please lay out the Christmas poster text as separate layers for 9:16 and 16:9.' }, cfg);
  assert.strictEqual(r.ok, true, JSON.stringify(r));
  assert.ok(r.scanned >= 1);
});

for (const [name, mk] of [['Thai ID', () => `id ${canaryId()}`], ['mobile', () => `call ${canaryPhone()}`], ['API key', () => `key = ${canaryKey()}`]]) {
  test(`scan: canary ${name} in text refuses`, () => {
    const r = G.scan({ text: `poster brief\n${mk()}\n` }, cfg);
    assert.strictEqual(r.ok, false); assert.strictEqual(r.code, 'SCAN_HIT'); assert.ok(r.hits >= 1);
  });
}

test('scan: canary inside an attached text file refuses (files are scanned, not only the text)', () => {
  const f = put('brief.md', `# brief\n${canaryId()}\n`);
  const c = G.checkFile(f, cfg, 'dot-designer'); assert.ok(c.ok, c.code);
  const r = G.scan({ text: 'see file', files: [c] }, cfg);
  assert.strictEqual(r.code, 'SCAN_HIT');
});

test('scan: canary in an image\'s embedded strings refuses', () => {
  const f = put('meta.png', Buffer.concat([PNG, Buffer.from(`\0tEXtComment\0${canaryKey()}\0`)]));
  const c = G.checkFile(f, cfg, 'dot-designer'); assert.ok(c.ok, c.code);
  assert.strictEqual(G.scan({ text: 'image', files: [c] }, cfg).code, 'SCAN_HIT');
});

test('scan: a broken scanner is UNTESTED, never a pass', () => {
  const bad = path.join(TMP, 'fake-scan.sh'); fs.writeFileSync(bad, '#!/bin/bash\necho fine\nexit 0\n');
  const r = G.scan({ text: 'hello there' }, { ...cfg, scanner: bad });
  assert.strictEqual(r.ok, false); assert.strictEqual(r.code, 'SCAN_UNTESTED');
});

test('files: allowed png under a repo output/ passes with sha256', () => {
  const c = G.checkFile(put('x/poster.png', PNG), cfg, 'dot-designer');
  assert.strictEqual(c.ok, true); assert.strictEqual(c.kind, 'png'); assert.match(c.sha256, /^[0-9a-f]{64}$/);
});

test('files: roots are per user (security 9c2b0817 fix 1)', () => {
  const other = path.join(TMP, 'repos', 'Writer-Oracle', 'output'); fs.mkdirSync(other, { recursive: true });
  const f = path.join(other, 'w.png'); fs.writeFileSync(f, PNG);
  assert.strictEqual(G.checkFile(f, cfg, 'dot-designer').code, 'FILE_ROOT', "another repo's output/ is not dot-designer's");
  const s = path.join(TMP, 'scratch', 's.png'); fs.writeFileSync(s, PNG);
  assert.strictEqual(G.checkFile(s, cfg, 'dot-designer').ok, true, 'dot scratch is allowed');
  const mine = put('ok.png', PNG);
  assert.strictEqual(G.checkFile(mine, cfg, 'dot-designer').ok, true);
  assert.strictEqual(G.checkFile(mine, cfg, 'dot-writer').code, 'FILE_ROOT', 'a user with no roots row sends no files');
  assert.strictEqual(G.checkFile(mine, cfg, undefined).code, 'FILE_ROOT');
});

test('files: path refusals', () => {
  const cases = [
    [put('ψ/notes.md', 'x'), 'FILE_DENIED:psi'],
    [put('.env', 'A=1'), 'FILE_DENIED:env'],
    [put('.env.local', 'A=1'), 'FILE_DENIED:env'],
    [put('.ssh/id.txt', 'x'), 'FILE_DENIED:ssh'],
    [put('.claude/x.md', 'x'), 'FILE_DENIED:claude'],
    [put('relay/q.txt', 'x'), 'FILE_DENIED:relay-state'],
    [put('dead-letter.txt', 'x'), 'FILE_DENIED:relay-state'],
    [path.join(out, 'missing.png'), 'FILE_MISSING'],
    [put('run.sh', '#!/bin/sh\n'), 'FILE_TYPE'],
    [put('fake.png', 'not a png at all'), 'FILE_MAGIC'],
    [put('evil.pdf', PNG), 'FILE_MAGIC'],
    [put('empty.txt', ''), 'FILE_SIZE'],
  ];
  for (const [f, want] of cases) assert.strictEqual(G.checkFile(f, cfg, 'dot-designer').code, want, f);
  const outside = path.join(TMP, 'elsewhere.png'); fs.writeFileSync(outside, PNG);
  assert.strictEqual(G.checkFile(outside, cfg, 'dot-designer').code, 'FILE_ROOT');
  assert.strictEqual(G.checkFile(put('big.txt', 'x'.repeat(2 * 1024 * 1024)), { ...cfg, max_file_mb: 1 }, 'dot-designer').code, 'FILE_SIZE');
  assert.strictEqual(G.deniedWhy(path.join(os.homedir(), '.oracle/security/x.png')), 'oracle-security');
});

test('files: symlinks refused (file link and a linked directory on the way)', () => {
  const target = put('real.png', PNG);
  const link = path.join(out, 'link.png'); fs.symlinkSync(target, link);
  assert.strictEqual(G.checkFile(link, cfg, 'dot-designer').code, 'FILE_SYMLINK');
  const hidden = path.join(TMP, 'hiddendir'); fs.mkdirSync(hidden); fs.writeFileSync(path.join(hidden, 'k.png'), PNG);
  fs.symlinkSync(hidden, path.join(out, 'linkdir'));
  assert.strictEqual(G.checkFile(path.join(out, 'linkdir', 'k.png'), cfg, 'dot-designer').code, 'FILE_SYMLINK');
});

test('lock: a second holder is refused while the first holds it; released lock is free again', () => {
  const a = G.takeLock(cfg, 'one'); assert.ok(a.ok);
  const b = G.takeLock(cfg, 'two'); assert.strictEqual(b.ok, false); assert.strictEqual(b.code, 'BUSY');
  a.release();
  const c = G.takeLock(cfg, 'three'); assert.ok(c.ok); c.release();
});

test('lock: a dead holder (pid gone) is taken over', () => {
  const f = path.join(G.stateDir(cfg), 'dot.lock');
  fs.writeFileSync(f, JSON.stringify({ pid: 2 ** 22 - 3, start: 1, who: 'ghost' }));
  const a = G.takeLock(cfg, 'live'); assert.ok(a.ok); a.release();
});

test('cap: the hourly cap counts sent rows only', () => {
  const c2 = { ...cfg, state_dir: path.join(TMP, 'cap') };
  G.ledgerAppend(c2, { code: 'SCAN_HIT' });
  for (let i = 0; i < 2; i++) G.ledgerAppend(c2, { code: 'SENDING', sent: true });
  assert.ok(G.capCheck(c2).ok);
  G.ledgerAppend(c2, { code: 'SENDING', sent: true });
  const r = G.capCheck(c2); assert.strictEqual(r.ok, false); assert.strictEqual(r.code, 'CAP');
  assert.ok(G.capCheck(c2, Date.now() + 3601e3).ok, 'rows older than an hour do not count');
});

test('ledger: no request text in the ledger', () => {
  const c3 = { ...cfg, state_dir: path.join(TMP, 'led') };
  G.ledgerAppend(c3, { id: 'abcdef', from: 'dot-designer', text_sha256: G.sha256('secret words here') });
  assert.ok(!fs.readFileSync(path.join(c3.state_dir, 'ledger.jsonl'), 'utf8').includes('secret words'));
  assert.strictEqual(fs.statSync(path.join(c3.state_dir, 'ledger.jsonl')).mode & 0o777, 0o600);
  assert.strictEqual(fs.statSync(c3.state_dir).mode & 0o777, 0o700);
});

test('request: from must equal the broker-verified topic user, user allowlisted, shape bounded', () => {
  const ok = { id: 'abc123', from: 'dot-designer', text: 'hi' };
  assert.ok(G.validateRequest('dot-designer', ok, cfg).ok);
  assert.strictEqual(G.validateRequest('dot-designer', { ...ok, from: 'dot-bob' }, cfg).code, 'REQ_FROM');
  assert.strictEqual(G.validateRequest('dot-mallory', { ...ok, from: 'dot-mallory' }, cfg).code, 'REQ_USER');
  assert.strictEqual(G.validateRequest('dot-designer', { ...ok, id: '../x' }, cfg).code, 'REQ_ID');
  assert.strictEqual(G.validateRequest('dot-designer', { ...ok, text: '' }, cfg).code, 'REQ_TEXT');
  assert.strictEqual(G.validateRequest('dot-designer', { ...ok, text: 'x'.repeat(9000) }, cfg).code, 'REQ_TEXT');
  assert.strictEqual(G.validateRequest('dot-designer', { ...ok, files: 'a.png' }, cfg).code, 'REQ_FILES');
  assert.strictEqual(G.validateRequest('dot-designer', null, cfg).code, 'REQ_SHAPE');
});

test('quarantine: allowed image kept 0600 with sha256; html/exe dropped', () => {
  const d = G.stateDir(cfg, 'inbox', 'qtest');
  assert.strictEqual(fs.statSync(d).mode & 0o777, 0o700);
  const q = G.quarantineFile(d, 0, PNG);
  assert.ok(q.ok); assert.strictEqual(fs.statSync(q.path).mode & 0o777, 0o600); assert.strictEqual(q.sha256, G.sha256(PNG));
  assert.strictEqual(G.quarantineFile(d, 1, Buffer.from('<html><script>x</script>')).code, 'IN_TYPE');
  assert.strictEqual(G.quarantineFile(d, 2, Buffer.from([0x4d, 0x5a, 0x90, 0x00, 0x03])).code, 'IN_TYPE');
  assert.strictEqual(G.quarantineFile(d, 3, Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02])).code, 'IN_TYPE');
});

test.after(() => fs.rmSync(TMP, { recursive: true, force: true }));
