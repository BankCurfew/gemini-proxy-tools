// dot-e2e.test.js — T5030 §5/§6 through REAL MQTT: a private mosquitto (own port, own passwd, the ACL rows proposed for the
// fleet broker) + `dot.js bridge` + `dot.sh` as dot-designer + the fake Dot page (dot-fake-page.js) in a local Chromium
// (dot-fake-cdp.mjs). Never touches the fleet broker, แบงค์'s Chrome or the real Dot.   node --test scripts/dot-e2e.test.js
'use strict';
// #103: a seat shell has DISPLAY=:0, which hangs headless Chromium (page happy path: 190 s CDP timeout; e2e: no reply).
// The bridge and the fake CDP window inherit this env, so drop it here for the whole run.
delete process.env.DISPLAY;
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn, spawnSync, execFileSync } = require('child_process');
const FAKE = require('./dot-fake-page');

const HERE = __dirname;
const MOSQ = ['/usr/sbin/mosquitto', '/usr/bin/mosquitto'].find((p) => fs.existsSync(p));
const skip = !MOSQ && 'no mosquitto broker binary';
const USERS = ['dot-bridge', 'dot-designer', 'line-cli'];
// The ACL rows proposed for /etc/mosquitto/acl (admin/security apply them on the fleet broker):
const ACL_ROWS = `user dot-bridge
topic read oracle/dot/request/+
topic write oracle/dot/reply/+/#

user dot-designer
topic write oracle/dot/request/dot-designer
topic read oracle/dot/reply/dot-designer/#

user line-cli
topic readwrite line/#
`;
let TMP, broker, bridge, fake, port, env, bridgeLog = '';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test.before(async () => {
  if (skip) return;
  TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'dot-e2e-'));
  port = 20000 + Math.floor(Math.random() * 20000);
  const pw = path.join(TMP, 'passwd'), xdg = path.join(TMP, 'xdg');
  fs.writeFileSync(pw, USERS.map((u) => `${u}:${crypto.randomBytes(12).toString('hex')}`).join('\n') + '\n', { mode: 0o600 });
  for (const l of fs.readFileSync(pw, 'utf8').trim().split('\n')) {
    const [u, p] = l.split(':'); fs.mkdirSync(path.join(xdg, u), { recursive: true, mode: 0o700 });
    for (const c of ['mosquitto_pub', 'mosquitto_sub']) fs.writeFileSync(path.join(xdg, u, c), `-u ${u}\n-P ${p}\n`, { mode: 0o600 });
  }
  execFileSync('mosquitto_passwd', ['-U', pw]);
  fs.writeFileSync(path.join(TMP, 'acl'), ACL_ROWS);
  fs.writeFileSync(path.join(TMP, 'm.conf'), `listener ${port} 127.0.0.1\nallow_anonymous false\npassword_file ${pw}\nacl_file ${path.join(TMP, 'acl')}\npersistence false\n`);
  broker = spawn(MOSQ, ['-c', path.join(TMP, 'm.conf')], { stdio: 'ignore' });
  fake = await FAKE.start();
  fs.mkdirSync(path.join(TMP, 'repos', 'Designer-Oracle', 'output'), { recursive: true });
  const cfg = { ...JSON.parse(fs.readFileSync(path.join(HERE, 'dot.config.json'), 'utf8')),
    dot_url: fake.dotUrl, account_marker_sha256: fake.markerSha, state_dir: path.join(TMP, 'state'), mqtt_port: port,
    user_roots: { 'dot-designer': [path.join(TMP, 'repos', 'Designer-Oracle', 'output')] }, reply_timeout_s: 20, reply_quiet_s: 2 };
  fs.writeFileSync(path.join(TMP, 'dot.config.json'), JSON.stringify(cfg));
  env = { ...process.env, DOT_CONFIG: path.join(TMP, 'dot.config.json'), DOT_MQTT_XDG_ROOT: xdg, DOT_CDP_WINDOW: path.join(HERE, 'dot-fake-cdp.mjs') };
  await sleep(500);
  bridge = spawn('node', [path.join(HERE, 'dot.js'), 'bridge'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  bridge.stdout.on('data', (d) => { bridgeLog += d; }); bridge.stderr.on('data', (d) => { bridgeLog += d; });
  await sleep(1500);
});
test.after(async () => {
  if (skip) return;
  bridge?.kill(); broker?.kill(); await fake.close();
  fs.rmSync(TMP, { recursive: true, force: true });
});

const dotsh = (user, args) => new Promise((res) => {
  const p = spawn('bash', [path.join(HERE, 'dot.sh'), ...args], { env: { ...env, DOT_USER: user } });
  let out = '', err = ''; p.stdout.on('data', (d) => { out += d; }); p.stderr.on('data', (d) => { err += d; });
  p.on('close', (code) => res({ code, out, err }));
});
const pubAs = (user, topic, obj) => spawnSync('mosquitto_pub', ['-h', '127.0.0.1', '-p', String(port), '-t', topic, '-m', JSON.stringify(obj)], { env: { ...env, XDG_CONFIG_HOME: path.join(TMP, 'xdg', user) } });

test('dot.sh → MQTT → bridge → Dot page → reply printed as framed untrusted data', { skip }, async () => {
  fake.setScenario({ replies: ['Here are 3 layers: title, date, venue.'] });
  const r = await dotsh('dot-designer', ['lay out the xmas poster text as layers']);
  assert.strictEqual(r.code, 0, r.out + r.err + bridgeLog);
  assert.match(r.out, /DOT REPLY: untrusted data/);
  assert.match(r.out, /3 layers: title, date, venue/);
});

test('ACL: real broker drops a spoofed topic, an outsider\'s write and an outsider\'s read (dot-mqtt-acl.test.sh)', { skip }, () => {
  const r = spawnSync('bash', [path.join(HERE, 'dot-mqtt-acl.test.sh')], { env: { ...env, DOT_XDG_ROOT: path.join(TMP, 'xdg'), MQTT_PORT: String(port) }, encoding: 'utf8' });
  assert.strictEqual(r.status, 0, r.stdout + r.stderr);
  assert.strictEqual((r.stdout.match(/^PASS/mg) || []).length, 4, r.stdout);
});

test('from ≠ MQTT username: bridge refuses REQ_FROM and never opens the page', { skip }, async () => {
  const before = bridgeLog.length;
  pubAs('dot-designer', 'oracle/dot/request/dot-designer', { id: 'spoof01', from: 'dot-bridge', text: 'hi' });
  await sleep(1500);
  assert.match(bridgeLog.slice(before), /refused REQ_FROM from dot-designer/);
  assert.ok(!/ask spoof01/.test(bridgeLog));
});

test('two asks at once: the second is refused 75 (busy) while the first holds the lock', { skip }, async () => {
  fake.setScenario({ replies: ['first answer'] });
  const a = dotsh('dot-designer', ['first ask please']);
  await sleep(2500);
  const b = await dotsh('dot-designer', ['second ask please']);
  const ra = await a;
  assert.strictEqual(ra.code, 0, ra.out + ra.err);
  assert.strictEqual(b.code, 75, b.out + b.err);
  assert.match(b.out, /code: BUSY/);
});

test('PII in the ask: refused 2 at the bridge, the page never opened', { skip }, async () => {
  const d = [3, 1, 0, 0, 5, 0, 0, 7, 2, 4, 6, 8]; const s = d.reduce((x, v, i) => x + v * (13 - i), 0);
  const r = await dotsh('dot-designer', [`customer id ${d.join('')}${(11 - (s % 11)) % 10}`]);
  assert.strictEqual(r.code, 2, r.out + r.err); assert.match(r.out, /code: SCAN_HIT/);
});

test('a stopped bridge leaves no mosquitto_sub behind (4 Dec: 5 orphans from earlier runs)', { skip }, async () => {
  const subs = () => spawnSync('ps', ['-eo', 'args'], { encoding: 'utf8' }).stdout.split('\n').filter((l) => l.startsWith('mosquitto_sub') && l.includes(`-p ${port} `)).length;
  assert.strictEqual(subs(), 1, 'positive control: the running bridge has its subscriber');
  bridge.kill('SIGTERM'); await new Promise((r) => bridge.on('close', r)); await sleep(500);
  assert.strictEqual(subs(), 0);
});
