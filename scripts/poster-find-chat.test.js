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
function cli(args) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 't5346-'));
  fs.mkdirSync(path.join(home, '.oracle'));
  return spawnSync(process.execPath, [POSTER, ...args], { env: { ...process.env, HOME: home }, encoding: 'utf8', timeout: 20000 });
}
// security dceca0b4 MUST 1: a term under 3 characters is refused before any browser work ("a" matched 3/4 titles)
for (const args of [['find-chat'], ['find-chat', '--title', 'a'], ['find-chat', '--title', ' t '], ['find-chat', '--title', 'ab']]) {
  test(`${JSON.stringify(args.slice(1))}: usage, exit 1, before any browser work`, () => {
    const r = cli(args);
    assert.strictEqual(r.status, 1);
    assert.match(r.stderr, /Usage: poster\.js find-chat --title/);
    assert.doesNotMatch(r.stdout + r.stderr, /\[gate\]|\[connect\]|slot|Session/i);
  });
}
// security dceca0b4 MUST 2: more than 20 matches = the count only, no title in the output
const fmt = (hits, q) => run(`const p = require(${JSON.stringify(POSTER)}); process.stdout.write(JSON.stringify(p.formatMatches(${JSON.stringify(hits)}, ${JSON.stringify(q)}, "N chats read")));`);
const many = (n) => Array.from({ length: n }, (_, i) => ({ id: `id${i}`, title: `secret chat title ${i}`, updated: '2026-12-01' }));
test('21 matches: count only, exit 2, no title and no id printed', () => {
  const out = fmt(many(21), 'chat');
  assert.strictEqual(out.code, 2);
  assert.strictEqual(out.lines.length, 1);
  assert.match(out.lines[0], /^21 chats match "chat" \(more than 20\)/);
  assert.doesNotMatch(out.lines.join('\n'), /secret|id\d/);
});
test('20 matches: all 20 listed (the cap is > 20), exit 0', () => {
  const out = fmt(many(20), 'chat');
  assert.strictEqual(out.code, 0);
  assert.strictEqual(out.lines.filter(l => l.includes('secret chat title')).length, 20);
});
test('0 matches: exit 1', () => { assert.strictEqual(fmt([], 'zzz').code, 1); });
