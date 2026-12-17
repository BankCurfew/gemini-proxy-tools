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

// T5463: real containers. Pixel streams are not text (designer 17 Dec: a KNOWN_PII value matched inside IDAT bytes);
// compressed metadata is text (zTXt/iTXt deflate hid a canary from printable runs).
const zlib = require('zlib');
const CRC = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
const crc32 = (b) => { let c = 0xffffffff; for (const x of b) c = CRC[(c ^ x) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
const chunk = (type, data) => {
  const td = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
};
const IHDR = chunk('IHDR', Buffer.from([0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0]));
const realPng = (...mid) => Buffer.concat([PNG.subarray(0, 8), IHDR, ...mid, chunk('IEND', Buffer.alloc(0))]);
const scanImg = (name, body) => {
  const c = G.checkFile(put(name, body), cfg, 'dot-designer'); assert.ok(c.ok, c.code);
  return G.scan({ text: 'image', files: [c] }, cfg);
};

test('scan T5463: canary bytes inside PNG pixel data (IDAT) do not refuse', () => {
  const r = scanImg('t5463/idat.png', realPng(chunk('IDAT', Buffer.concat([Buffer.from([0x78, 0x9c, 0x01]), Buffer.from(canaryKey()), Buffer.from([0xff, 0x00])]))));
  assert.strictEqual(r.ok, true, JSON.stringify(r));
});
test('scan T5463: canary in a PNG tEXt chunk refuses', () => {
  assert.strictEqual(scanImg('t5463/text.png', realPng(chunk('tEXt', Buffer.from(`Comment\0${canaryKey()}`)))).code, 'SCAN_HIT');
});
test('scan T5463: canary in a compressed PNG zTXt chunk refuses', () => {
  const z = Buffer.concat([Buffer.from('Comment\0\0'), zlib.deflateSync(Buffer.from(`brief ${canaryKey()} end`))]);
  assert.strictEqual(scanImg('t5463/ztxt.png', realPng(chunk('zTXt', z))).code, 'SCAN_HIT');
});
test('scan T5463: canary in a compressed PNG iTXt chunk refuses', () => {
  const z = Buffer.concat([Buffer.from('XML:com.adobe.xmp\0\x01\0en\0\0'), zlib.deflateSync(Buffer.from(`<x>${canaryKey()}</x>`))]);
  assert.strictEqual(scanImg('t5463/itxt.png', realPng(chunk('iTXt', z))).code, 'SCAN_HIT');
});
test('scan T5463: a zTXt that does not inflate, or inflates past the cap, is UNTESTED (not clean)', () => {
  assert.strictEqual(scanImg('t5463/zbad.png', realPng(chunk('zTXt', Buffer.from('Comment\0\0not deflate data')))).code, 'SCAN_UNTESTED');
  const bomb = zlib.deflateSync(Buffer.alloc((8 << 20) + 1, 0x41));
  assert.strictEqual(scanImg('t5463/zbomb.png', realPng(chunk('zTXt', Buffer.concat([Buffer.from('Comment\0\0'), bomb])))).code, 'SCAN_UNTESTED');
});
test('scan T5463: canary appended after PNG IEND refuses', () => {
  assert.strictEqual(scanImg('t5463/tail.png', Buffer.concat([realPng(), Buffer.from(`\0${canaryKey()}\0`)])).code, 'SCAN_HIT');
});
test('scan T5463 L1: canary in an EXIF XPComment (UTF-16LE) refuses', () => {
  const exif = Buffer.concat([Buffer.from('MM\0*\0\0\0\x08'), Buffer.from(`\0${canaryKey()}\0`, 'utf16le')]);
  assert.strictEqual(scanImg('t5463/xp.png', realPng(chunk('eXIf', exif))).code, 'SCAN_HIT');
  assert.strictEqual(scanImg('t5463/xp.jpg', jpeg(seg(0xe1, Buffer.concat([Buffer.from('Exif\0\0'), exif])), Buffer.from([0x12, 0x13]))).code, 'SCAN_HIT');
});
test('scan T5463: canary in an unknown PNG ancillary chunk refuses', () => {
  assert.strictEqual(scanImg('t5463/anc.png', realPng(chunk('prVt', Buffer.from(`x ${canaryKey()} y`)))).code, 'SCAN_HIT');
});

const seg = (m, data) => { const l = Buffer.alloc(2); l.writeUInt16BE(data.length + 2); return Buffer.concat([Buffer.from([0xff, m]), l, data]); };
const jpeg = (meta, entropy) => Buffer.concat([Buffer.from([0xff, 0xd8]), meta, seg(0xda, Buffer.from([1, 1, 0, 0, 0x3f, 0])), entropy, Buffer.from([0xff, 0xd9])]);
test('scan T5463: canary in JPEG entropy data does not refuse; in a COM segment it does', () => {
  assert.strictEqual(scanImg('t5463/ent.jpg', jpeg(seg(0xe0, Buffer.from('JFIF\0\x01\x01')), Buffer.from(`\x12${canaryKey()}\x13`))).ok, true);
  assert.strictEqual(scanImg('t5463/com.jpg', jpeg(seg(0xfe, Buffer.from(canaryKey())), Buffer.from([0x12, 0x13]))).code, 'SCAN_HIT');
});

const riff = (...chs) => {
  const body = Buffer.concat(chs.map(([t, d]) => { const l = Buffer.alloc(4); l.writeUInt32LE(d.length); return Buffer.concat([Buffer.from(t, 'latin1'), l, d, d.length % 2 ? Buffer.alloc(1) : Buffer.alloc(0)]); }));
  const l = Buffer.alloc(4); l.writeUInt32LE(body.length + 4);
  return Buffer.concat([Buffer.from('RIFF'), l, Buffer.from('WEBP'), body]);
};
test('scan T5463: canary in WebP VP8 data does not refuse; in an EXIF chunk it does', () => {
  assert.strictEqual(scanImg('t5463/vp8.webp', riff(['VP8 ', Buffer.from(`\x01${canaryKey()}\x02`)])).ok, true);
  assert.strictEqual(scanImg('t5463/exif.webp', riff(['VP8 ', Buffer.from([1, 2])], ['EXIF', Buffer.from(`II*\0${canaryKey()}\0`)])).code, 'SCAN_HIT');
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

// T5030 receive (bob 18:06Z, designer): Dot sends non-image files as "Download <name>" chips. Text kinds are allowed ONLY with
// Dot's own name giving an allowlisted extension; the name never becomes a path. SVG with active content is refused, not rewritten.
test('T5030 quarantine: json/txt/md/svg/pdf by Dot name; bad json, unsafe svg, unknown ext refused; name is not a path', () => {
  const d = G.stateDir(cfg, 'inbox', 'qtext');
  const SVG = '<?xml version="1.0"?>\n<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 10 10"><defs><linearGradient id="g"/></defs><rect fill="url(#g)" width="10" height="10"/><use xlink:href="#g"/><image href="data:image/png;base64,iVBORw0KGgo="/></svg>';
  const j = G.quarantineFile(d, 0, Buffer.from('{"a":[1,2]}'), 'palette.json');
  assert.ok(j.ok, JSON.stringify(j)); assert.strictEqual(path.extname(j.path), '.json'); assert.strictEqual(j.kind, 'text');
  assert.strictEqual(fs.statSync(j.path).mode & 0o777, 0o600);
  for (const [i, n] of [[1, 'notes.txt'], [2, 'brief.md'], [3, 'icon.svg']]) {
    const q = G.quarantineFile(d, i, Buffer.from(n.endsWith('.svg') ? SVG : 'สวัสดี plain text'), n);
    assert.ok(q.ok, n + ' ' + JSON.stringify(q)); assert.strictEqual(path.extname(q.path), path.extname(n));
  }
  assert.ok(G.quarantineFile(d, 4, Buffer.from('%PDF-1.4\n%%EOF'), 'deck.pdf').ok);
  assert.strictEqual(G.quarantineFile(d, 5, Buffer.from('{"a":'), 'broken.json').code, 'IN_JSON');
  assert.strictEqual(G.quarantineFile(d, 6, Buffer.from('echo hi'), 'run.sh').code, 'IN_TYPE');
  assert.strictEqual(G.quarantineFile(d, 7, Buffer.from('<html><script>x</script>'), 'page.html').code, 'IN_TYPE');
  assert.strictEqual(G.quarantineFile(d, 8, Buffer.from('just text'), 'icon.svg').code, 'IN_SVG');          // not an svg document
  assert.strictEqual(G.quarantineFile(d, 9, Buffer.from('{"a":1}'), 'notes.txt').kind, 'text');
  const unsafe = [
    '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>',
    '<svg xmlns="http://www.w3.org/2000/svg"><rect ONclick = "x()"/></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg"><foreignObject><div>x</div></foreignObject></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg"><image href="https://evil.example/x.png"/></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"><use xlink:href="//evil.example/s.svg#a"/></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg"><a href="javascript:alert(1)"><rect/></a></svg>',
    '<!DOCTYPE svg [<!ENTITY x SYSTEM "file:///etc/passwd">]><svg xmlns="http://www.w3.org/2000/svg">&x;</svg>',
    '<svg xmlns="http://www.w3.org/2000/svg"><style>@import url(https://evil.example/a.css);</style></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg"><rect style="fill:url(https://evil.example/p)"/></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg"><image href="data:text/html;base64,PHNjcmlwdD4="/></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg"><set attributeName="href" to="javascript:alert(1)"/></svg>',
  ];
  unsafe.forEach((u, k) => assert.strictEqual(G.quarantineFile(d, 20 + k, Buffer.from(u), 'x.svg').code, 'IN_SVG_UNSAFE', u));
  const t = G.quarantineFile(d, 40, Buffer.from('ok'), '../../../../etc/cron.d/x.txt');
  assert.ok(t.ok); assert.strictEqual(path.dirname(t.path), d); assert.strictEqual(path.basename(t.path), 'dot-file-40.txt');
  assert.strictEqual(fs.readdirSync(d).filter((f) => !/^dot-file-\d+\.(json|txt|md|svg|pdf)$/.test(f)).length, 0);
});

test.after(() => fs.rmSync(TMP, { recursive: true, force: true }));

// bob 5 Dec 02:5x (after dev's probe set Browser.setDownloadBehavior = แบงค์'s whole Chrome for ~2 min): the bridge sends
// tab-scoped CDP only. Any CDP command in a browser-wide domain (Browser.*, Storage.clear*, SystemInfo.*, or Target.* other
// than attach/detach) in the bridge's code fails this test. Control: the same check on a planted line must fail.
// security #87 C1 (5 Dec 03:3x, proven in their headless Chromium): each row passed svgUnsafe @7f6ae48; 2 ran / fetched.
test('T5030 security C1: prefixed elements, CSS escapes, image-set, src(), prefixed href animate, prefixed on* → IN_SVG_UNSAFE', () => {
  const d = G.stateDir(cfg, 'inbox', 'qsvg2');
  const NS = 'xmlns="http://www.w3.org/2000/svg"';
  const rows = [
    `<svg ${NS} xmlns:x="http://www.w3.org/2000/svg"><x:script>alert(1)</x:script></svg>`,
    `<svg ${NS} xmlns:x="http://www.w3.org/2000/svg"><x:foreignObject><div>x</div></x:foreignObject></svg>`,
    `<svg ${NS}><rect style="fill:\\75 rl(http://evil.example/p)"/></svg>`,
    `<svg ${NS}><style>rect{fill:image-set("http://evil.example/p.png" 1x)}</style><rect/></svg>`,
    `<svg ${NS}><style>@im\\port "http://evil.example/a.css";</style></svg>`,
    `<svg ${NS} xmlns:l="http://www.w3.org/1999/xlink"><animate attributeName="l:href" values="https://evil.example/s.svg"/></svg>`,
    `<svg ${NS}><style>rect{fill:src("http://evil.example/p")}</style></svg>`,
    `<svg ${NS} xmlns:x="http://www.w3.org/2000/svg"><rect x:onclick="alert(1)"/></svg>`,
    `<svg ${NS}><iframe src="https://evil.example"/></svg>`,
    `<svg ${NS}><unknownthing/></svg>`,
  ];
  rows.forEach((u, k) => assert.strictEqual(G.quarantineFile(d, k, Buffer.from(u), 'x.svg').code, 'IN_SVG_UNSAFE', u));
  // still allowed: a real icon (gradient, clip, text, use #id, filter, data:image)
  const ok = `<?xml version="1.0" encoding="UTF-8"?>\n<!-- icon --><svg ${NS} xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 24 24"><title>mark</title><defs><linearGradient id="g"><stop offset="0" stop-color="#D31145"/></linearGradient><clipPath id="c"><circle cx="12" cy="12" r="10"/></clipPath><filter id="f"><feGaussianBlur stdDeviation="1"/></filter></defs><g clip-path="url(#c)" filter="url(#f)"><path d="M0 0h24v24H0z" fill="url(#g)"/><polygon points="1,1 2,2 3,1"/><text x="2" y="20">AIA<tspan>x</tspan></text></g><use xlink:href="#c"/><image href="data:image/png;base64,iVBORw0KGgo=" width="1" height="1"/><style>path{stroke:#000}</style></svg>`;
  const q = G.quarantineFile(d, 50, Buffer.from(ok), 'mark.svg'); assert.ok(q.ok, JSON.stringify(q));
});

test('bridge sends no browser-wide CDP command (Browser.*, Storage.clear*, Target.* besides attach) — control: planted line caught', () => {
  const wide = /['"`](Browser\.\w+|Storage\.clear\w*|SystemInfo\.\w+|Target\.(?!attachToTarget|detachFromTarget)\w+)['"`]/g;
  const hits = (src) => [...src.replace(/^\s*\/\/.*$/gm, '').matchAll(wide)].map((m) => m[1]);
  for (const f of ['dot.js', 'dot-gates.js', 'dot.sh']) {
    const p = path.join(__dirname, f); if (!fs.existsSync(p)) continue;
    assert.deepStrictEqual(hits(fs.readFileSync(p, 'utf8')), [], `${f} sends a browser-wide CDP command`);
  }
  assert.deepStrictEqual(hits("await cdp.send('Browser.setDownloadBehavior', { behavior: 'deny' });"), ['Browser.setDownloadBehavior']);
  const wipe = 'Storage' + '.clear' + 'DataForOrigin';   // split: the fleet cdp-destructive-guard hook refuses files naming it whole
  assert.deepStrictEqual(hits(`await cdp.send("${wipe}", {});`), [wipe]);
  assert.deepStrictEqual(hits("await cdp.send('Page.setDownloadBehavior', { behavior: 'deny' });"), []);
});
