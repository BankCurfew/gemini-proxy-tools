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

// bob B (20:28): size-only only for gen raw on --brand financialcrew; raw on another brand keeps the 1080x1920 check
const dimsFor = (type, brand) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 't5169-home-'));
  fs.mkdirSync(path.join(home, '.oracle'));
  const r = spawnSync(process.execPath, ['-e', `const p = require(${JSON.stringify(path.join(__dirname, 'poster.js'))});
    process.stdout.write(JSON.stringify(p.qaChecksDims(${JSON.stringify(type)}, ${JSON.stringify(brand)})))`],
    { env: { ...process.env, HOME: home }, encoding: 'utf8', timeout: 20000 });
  return JSON.parse(r.stdout.trim().split('\n').pop());
};
test('qaChecksDims: off only for raw + financialcrew', () => {
  assert.strictEqual(dimsFor('raw', 'financialcrew'), false);
  assert.strictEqual(dimsFor('raw', 'FinancialCrew'), false);
  assert.strictEqual(dimsFor('raw', 'atw'), true);         // raw on another brand: still 1080x1920-checked
  assert.strictEqual(dimsFor('raw', null), true);          // raw with no --brand
  assert.strictEqual(dimsFor('atw', 'financialcrew'), true);
});

test('gen flow: the one qaGate call takes its dims from qaChecksDims(type, BRAND_FLAG)', () => {
  const src = fs.readFileSync(path.join(__dirname, 'poster.js'), 'utf8');
  const calls = src.match(/qaGate\(dest[^)]*\)\s*\}?\)?/g) ?? [];
  assert.deepStrictEqual(src.match(/qaGate\(dest, \{ dims: [^}]*\}\)/g), ['qaGate(dest, { dims: qaChecksDims(type, BRAND_FLAG) })']);
  assert.strictEqual(calls.length, 1);
});
