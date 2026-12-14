// T5346: find-chat --title is a read-only title search; only the matches are printed.
// Run: node --test scripts/poster-find-chat.test.js   (no browser: matchChats is pure; the usage check exits before any CDP work)
const test = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const POSTER = path.join(__dirname, 'poster.js');
function run(code) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 't5346-'));
  fs.mkdirSync(path.join(home, '.oracle'));
  const r = spawnSync(process.execPath, ['-e', code], { env: { ...process.env, HOME: home }, encoding: 'utf8', timeout: 20000 });
  assert.strictEqual(r.status, 0, r.stderr);
  return JSON.parse(r.stdout.trim().split('\n').at(-1));   // poster.js prints a config line on load
}
const match = (items, q) => run(`const p = require(${JSON.stringify(POSTER)}); process.stdout.write(JSON.stringify(p.matchChats(${JSON.stringify(items)}, ${JSON.stringify(q)})));`);

const ITEMS = [
  { id: 'a1', title: 'The Millionaire’s Club', update_time: '2026-12-13T10:00:00Z' },
  { id: 'b2', title: 'DreamBank   reel ideas', update_time: '2026-12-12T10:00:00Z' },
  { id: 'c3', title: 'โปสเตอร์ วันแม่', update_time: '2026-12-11T10:00:00Z' },
  { id: 'd4', title: null, update_time: '2026-12-10T10:00:00Z' },
];

test("case-insensitive, curly vs straight apostrophe, extra spaces", () => {
  assert.deepStrictEqual(match(ITEMS, "the millionaire's").map(h => h.id), ['a1']);
  assert.deepStrictEqual(match(ITEMS, 'dreambank reel').map(h => h.id), ['b2']);
});
test('Thai title, and the hit carries id · title · updated only', () => {
  assert.deepStrictEqual(match(ITEMS, 'วันแม่'), [{ id: 'c3', title: 'โปสเตอร์ วันแม่', updated: '2026-12-11T10:00:00Z' }]);
});
test('no match = empty; an empty or blank query matches nothing (never "every chat")', () => {
  assert.deepStrictEqual(match(ITEMS, 'nothing like this'), []);
  assert.deepStrictEqual(match(ITEMS, '   '), []);
  assert.deepStrictEqual(match(ITEMS, ''), []);
});
test('find-chat without --title: usage, exit 1, before any browser work', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 't5346-'));
  fs.mkdirSync(path.join(home, '.oracle'));
  const r = spawnSync(process.execPath, [POSTER, 'find-chat'], { env: { ...process.env, HOME: home }, encoding: 'utf8', timeout: 20000 });
  assert.strictEqual(r.status, 1);
  assert.match(r.stderr, /Usage: poster\.js find-chat --title/);
  assert.doesNotMatch(r.stdout + r.stderr, /\[gate\]|\[connect\]|slot/i);
});
