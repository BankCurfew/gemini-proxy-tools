// T5169 (admin): a run started for another oracle (e.g. lambo-poster.sh) heartbeats under POSTER_HB_ORACLE, not Designer.
// Run: node --test scripts/poster-hb-oracle-env.test.js   (no browser: requires poster.js as a module, HOME = temp dir)
const test = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function feedAfter(extraEnv, body) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 't5169-'));
  fs.mkdirSync(path.join(home, '.oracle'));
  const env = { ...process.env, HOME: home, ...extraEnv };
  if (!('POSTER_HB_ORACLE' in extraEnv)) delete env.POSTER_HB_ORACLE;
  const r = spawnSync(process.execPath, ['-e', `const p = require(${JSON.stringify(path.join(__dirname, 'poster.js'))}); ${body}`],
    { env, encoding: 'utf8', timeout: 20000 });
  assert.strictEqual(r.status, 0, r.stderr);
  const f = path.join(home, '.oracle/feed.log');
  return fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').filter(Boolean) : [];
}

const BODY = `p.heartbeat('T9169', 5, 'generation-started'); p.heartbeat('T9169', 100, 'done');`;

test('POSTER_HB_ORACLE set: every heartbeat line names that oracle', () => {
  const lines = feedAfter({ POSTER_HB_ORACLE: 'Lamborghini-Oracle' }, BODY);
  assert.strictEqual(lines.length, 2);
  for (const l of lines) assert.match(l, /^\S+ \S+ \| Lamborghini-Oracle \| .*\| Lamborghini-Oracle \| heartbeat » HB: T9169 /);
});

test('POSTER_HB_ORACLE unset: lines name the config oracle (Designer-Oracle)', () => {
  const lines = feedAfter({}, BODY);
  assert.strictEqual(lines.length, 2);
  for (const l of lines) assert.match(l, /\| Designer-Oracle \| .*\| Designer-Oracle \| heartbeat » HB: T9169 /);
});

test('POSTER_HB_ORACLE set: the feed action line names it too', () => {
  const lines = feedAfter({ POSTER_HB_ORACLE: 'Lamborghini-Oracle' }, `p.logToFeed('c1', 'abcd1234', 'generate');`);
  assert.match(lines[0], /\| Lamborghini-Oracle \| poster\.js \| generate \|/);
});
