// T5084 (designer, Mon UAT): Financial Crew (Milk, Lamborghini's images) has its own forbid list, same pattern as dreambank T3585.
// Run: node --test scripts/poster-brand-forbid.test.js   (no browser: requires poster.js as a module, HOME = temp dir)
const test = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function check(brand, prompt) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 't5084-'));
  fs.mkdirSync(path.join(home, '.oracle'));
  const r = spawnSync(process.execPath, ['-e', `const p = require(${JSON.stringify(path.join(__dirname, 'poster.js'))}); process.stdout.write(JSON.stringify(p.assertBrandMatch(${JSON.stringify(brand)}, ${JSON.stringify(prompt)})));`],
    { env: { ...process.env, HOME: home }, encoding: 'utf8', timeout: 20000 });
  assert.strictEqual(r.status, 0, r.stderr);
  return JSON.parse(r.stdout.trim().split("\n").at(-1));   // poster.js prints a config line on load
}

const FORBID = ['iagency', 'i-agency', '@iagencyaia', 'd31145', 'c8102e', 'wealthbanks', 'wealthbanks.net', 'wealth-bank', 'prestige white', 'wewealth', 'dreambank', 'น้องวิง'];

test('financialcrew: a clean Financial Crew prompt passes (was refused: no forbid list = unchecked)', () => {
  assert.deepStrictEqual(check('financialcrew', 'Financial Crew poster, Lamborghini garage, navy and silver'), { ok: true });
});

for (const tok of FORBID) {
  test(`financialcrew refuses "${tok}"`, () => {
    const v = check('financialcrew', `Financial Crew poster with ${tok.toUpperCase()} in it`);
    assert.strictEqual(v.ok, false);
    assert.match(v.reason, /cross-brand token/);
  });
}

test('dreambank list unchanged (control)', () => {
  assert.strictEqual(check('dreambank', 'DreamBank reel cover, wealthbanks.net').ok, false);
  assert.deepStrictEqual(check('dreambank', 'DreamBank reel cover'), { ok: true });
});
