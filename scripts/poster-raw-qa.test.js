// T5169 (admin 7 Dec): `gen raw` keeps the source size (no resizeToIG), yet the QA gate checked 1080x1920 →
// every Lamborghini source image logged "QA-fail: wrong dimensions" (1086x1448). Raw = size check only.
// Run: node --test scripts/poster-raw-qa.test.js   (no browser; needs ImageMagick convert + identify)
const test = require('node:test');
const assert = require('node:assert');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 't5169-'));
const img = (w, h) => {   // noise, so the PNG clears the 50 KB size floor
  const f = path.join(dir, `${w}x${h}.png`);
  execFileSync('convert', ['-size', `${w}x${h}`, 'xc:', '+noise', 'Random', f]);
  return f;
};
// poster.js reads its config from HOME at require time: a temp HOME keeps the run off the real ~/.oracle
const qa = (file, opts) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 't5169-home-'));
  fs.mkdirSync(path.join(home, '.oracle'));
  const r = spawnSync(process.execPath, ['-e', `const p = require(${JSON.stringify(path.join(__dirname, 'poster.js'))});
    process.stdout.write(JSON.stringify(p.qaGate(${JSON.stringify(file)}${opts ? ', ' + JSON.stringify(opts) : ''})))`],
    { env: { ...process.env, HOME: home }, encoding: 'utf8', timeout: 20000 });
  return JSON.parse(r.stdout.trim().split('\n').pop());
};

test('story size: 1080x1920 passes, 1086x1448 fails (default = dimension check on)', () => {
  assert.strictEqual(qa(img(1080, 1920)).pass, true);
  const r = qa(img(1086, 1448));
  assert.strictEqual(r.pass, false);
  assert.match(r.reason, /wrong dimensions: 1086x1448/);
});

test('raw source art (dims: false): 1086x1448 passes on size alone', () => {
  const r = qa(img(1086, 1448), { dims: false });
  assert.strictEqual(r.pass, true, JSON.stringify(r));
});

test('raw still fails a too-small file (size check stays)', () => {
  const f = path.join(dir, 'tiny.png');
  execFileSync('convert', ['-size', '20x20', 'xc:white', f]);
  assert.strictEqual(qa(f, { dims: false }).pass, false);
});

test('gen flow: the one qaGate call turns the dimension check off for raw only', () => {
  const src = fs.readFileSync(path.join(__dirname, 'poster.js'), 'utf8');
  const calls = src.match(/qaGate\(dest[^)]*\)/g) ?? [];
  assert.deepStrictEqual(calls, ["qaGate(dest, { dims: type !== 'raw' })"]);
});
