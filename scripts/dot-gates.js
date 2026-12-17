// dot-gates.js — T5030 security gates for the ChatGPT Dot bridge (security criteria 4 Dec 2569 21:2x, plan bob T5030).
// Pure Node, no browser: everything here runs BEFORE anything reaches chatgpt.com (outbound) or an oracle (inbound).
//   §1 outbound: text + every file through the fleet pre-push scanner (one gate, two callers: the real
//      Admin-Oracle/scripts/pre-push-scan.sh on a throwaway repo, never a copy of its patterns) · file allowlist by
//      type + path + size, realpath, symlinks refused, deny list (security, ssh, claude, ψ, relay/dead-letter, .env)
//   §3 inbound: the same scan on Dot's reply · downloads to a 0700 quarantine, magic-byte type check, sha256 · text files
//      (json/txt/md/svg) only under Dot's own allowlisted file extension, json must parse, svg with active/external content refused
//   §5 one request at a time (lock), per-hour cap, request ledger with codes/sha only (never the content)
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const zlib = require('zlib');

const HOME = os.homedir();
const CONFIG = process.env.DOT_CONFIG || path.join(__dirname, 'dot.config.json');

// Exit codes (poster.js family): 0 ok · 1 error · 2 refused by a gate · 3 wrong page/account (nothing typed) ·
// 4 sent, no reply before the timeout · 75 busy (lock or slot held, nothing sent, retry later)
const EXIT = { OK: 0, ERROR: 1, REFUSED: 2, WRONG_PAGE: 3, TIMEOUT: 4, BUSY: 75 };

function loadConfig(file = CONFIG) {
  const c = JSON.parse(fs.readFileSync(file, 'utf8'));
  const exp = (p) => String(p).replace(/^~(?=\/|$)/, HOME);
  c.state_dir = exp(c.state_dir || '~/.oracle/dot');
  if (process.env.DOT_STATE_DIR) c.state_dir = process.env.DOT_STATE_DIR;   // tests only
  // security 9c2b0817 fix 1: file roots are PER MQTT USER (image pixels can't be scanned, so the path is the only control);
  // a user with no row may send no files. A new row = a security read.
  c.user_roots = Object.fromEntries(Object.entries(c.user_roots || {}).map(([u, rs]) => [u, rs.map(exp)]));
  c.scanner = exp(process.env.DOT_SCANNER || c.scanner);
  if (process.env.DOT_SLOT) c.slot = process.env.DOT_SLOT;   // e.g. dev probes from its own slot L1
  return c;
}

function stateDir(cfg, ...sub) {
  const d = path.join(cfg.state_dir, ...sub);
  fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  fs.chmodSync(d, 0o700);
  return d;
}

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

// ---------- §1 files: type, path, size ----------
const TYPES = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', pdf: 'application/pdf', txt: 'text/plain', md: 'text/markdown' };

// Real type from the first bytes; text = valid UTF-8 with no NUL. null = not an allowed type.
function magicType(buf) {
  if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpg';
  if (buf.length >= 12 && buf.subarray(0, 4).toString('latin1') === 'RIFF' && buf.subarray(8, 12).toString('latin1') === 'WEBP') return 'webp';
  if (buf.length >= 5 && buf.subarray(0, 5).toString('latin1') === '%PDF-') return 'pdf';
  if (buf.includes(0)) return null;
  try { new TextDecoder('utf-8', { fatal: true }).decode(buf); return 'text'; } catch { return null; }
}
const extKind = (ext) => (ext === 'txt' || ext === 'md' ? 'text' : ext === 'jpeg' ? 'jpg' : ext);

// Deny list on the REAL path (after realpath): any of these anywhere refuses, even inside an allowed root.
function deniedWhy(real) {
  const segs = real.split(path.sep);
  if (real.startsWith(path.join(HOME, '.oracle/security') + path.sep) || real === path.join(HOME, '.oracle/security')) return 'oracle-security';
  if (segs.includes('.ssh')) return 'ssh';
  if (segs.includes('.claude')) return 'claude';
  if (segs.includes('ψ')) return 'psi';
  if (segs.some((s) => /^(relay|dead-?letter|outbox)$/i.test(s)) || /relay|dead-?letter/i.test(path.basename(real))) return 'relay-state';
  if (/^\.env(\.|$)/.test(path.basename(real)) || segs.includes('mqtt-credentials')) return 'env';
  return null;
}

// (file, cfg, mqtt user) → { ok, code, real, kind, size, sha256 } · codes: FILE_MISSING, FILE_SYMLINK, FILE_DENIED:<why>, FILE_ROOT,
// FILE_TYPE, FILE_MAGIC, FILE_SIZE. Symlinks are refused anywhere in the path (resolve, compare, refuse).
function checkFile(p, cfg, user) {
  const abs = path.resolve(p);
  let st;
  try { st = fs.lstatSync(abs); } catch { return { ok: false, code: 'FILE_MISSING' }; }
  if (st.isSymbolicLink()) return { ok: false, code: 'FILE_SYMLINK' };
  let real;
  try { real = fs.realpathSync(abs); } catch { return { ok: false, code: 'FILE_MISSING' }; }
  if (real !== abs) return { ok: false, code: 'FILE_SYMLINK' };   // a symlinked directory on the way
  if (!st.isFile()) return { ok: false, code: 'FILE_TYPE' };
  const why = deniedWhy(real);
  if (why) return { ok: false, code: `FILE_DENIED:${why}` };
  if (!((cfg.user_roots || {})[user] || []).some((r) => inRoot(real, r))) return { ok: false, code: 'FILE_ROOT' };
  const ext = path.extname(real).slice(1).toLowerCase();
  if (!TYPES[ext]) return { ok: false, code: 'FILE_TYPE' };
  const max = (cfg.max_file_mb || 20) * 1024 * 1024;
  if (st.size > max || st.size === 0) return { ok: false, code: 'FILE_SIZE' };
  const buf = fs.readFileSync(real);
  if (magicType(buf) !== extKind(ext)) return { ok: false, code: 'FILE_MAGIC' };
  return { ok: true, code: 'OK', real, kind: extKind(ext), size: st.size, sha256: sha256(buf) };
}

// An allowed root is a directory pattern: a plain dir, or one with ONE '*' segment (repo name), e.g.
// /home/x/repos/github.com/BankCurfew/*/output → any repo's output/**.
function inRoot(real, root) {
  const rs = root.split(path.sep), fs_ = real.split(path.sep);
  if (fs_.length <= rs.length) return false;
  return rs.every((seg, i) => seg === '*' ? fs_[i] && !fs_[i].startsWith('.') : seg === fs_[i]);
}

// ---------- §1/§3 the scan: the real fleet scanner on a throwaway repo ----------
// Pass = scanner rc 0 AND its summary says it scanned at least the files we wrote AND KNOWN_PII checked ≥1 commit.
// Anything else = refuse (the scanner returns 0 on its own instrument failure, so rc 0 alone is not a pass).
// Images cannot be read for text; their metadata (T5463: parsed chunks/segments, compressed text inflated, pixel streams skipped)
// and their names are scanned; an unparseable image falls back to printable runs of the whole file. PDFs via pdftotext.
function scan({ text, files = [] }, cfg) {
  const work = fs.mkdtempSync(path.join(stateDir(cfg, 'scan'), 'r-'));
  try {
    const d = path.join(work, 'dot'); fs.mkdirSync(d);
    const parts = [['request.txt', `${text || ''}\n${files.map((f) => path.basename(f.real || f)).join('\n')}\n`]];
    files.forEach((f, i) => {
      const real = f.real || f, kind = f.kind || magicType(fs.readFileSync(real));
      if (kind === 'text') parts.push([`f${i}.txt`, fs.readFileSync(real, 'utf8')]);
      else if (kind === 'pdf') {
        const r = spawnSync('pdftotext', ['-q', real, '-'], { encoding: 'utf8', timeout: 60000, maxBuffer: 64 << 20 });
        if (r.status !== 0) throw Object.assign(new Error('pdftotext failed'), { code: 'SCAN_UNTESTED' });
        parts.push([`f${i}.pdf.txt`, r.stdout || ' ']);
      } else { const buf = fs.readFileSync(real); parts.push([`f${i}.strings.txt`, (imageMeta(buf) ?? printableRuns(buf)) || ' ']); }
    });
    for (const [n, body] of parts) fs.writeFileSync(path.join(d, n), body);
    const git = (...a) => spawnSync('/usr/bin/git', ['-c', 'core.hooksPath=/dev/null', '-c', 'user.email=dot@local', '-c', 'user.name=dot', ...a], { cwd: work, encoding: 'utf8' });
    if (git('init', '-q').status || git('add', '-A').status || git('commit', '-qm', 'dot').status) throw Object.assign(new Error('scan repo'), { code: 'SCAN_UNTESTED' });
    const sha = git('rev-parse', 'HEAD').stdout.trim();
    const r = spawnSync('bash', [cfg.scanner, 'origin', 'dot-local'], { cwd: work, input: `refs/heads/r ${sha} refs/heads/r ${'0'.repeat(40)}\n`, encoding: 'utf8', timeout: 180000, maxBuffer: 16 << 20 });
    const out = `${r.stdout || ''}\n${r.stderr || ''}`;
    if (r.status === 1) {
      const m = out.match(/BLOCKED — (\d+) hit/);
      return { ok: false, code: 'SCAN_HIT', hits: m ? +m[1] : 1 };
    }
    const scanned = +((out.match(/T988: (\d+) file\(s\) scanned/) || [])[1] || 0);
    const kp = +((out.match(/KNOWN_PII: (\d+) commit\(s\) checked/) || [])[1] || 0);
    if (r.status === 0 && scanned >= parts.length && kp >= 1 && /, 0 hits/.test(out)) return { ok: true, code: 'OK', hits: 0, scanned };
    return { ok: false, code: 'SCAN_UNTESTED', hits: 0, rc: r.status };
  } catch (e) {
    return { ok: false, code: e.code || 'SCAN_UNTESTED', hits: 0 };
  } finally { fs.rmSync(work, { recursive: true, force: true }); }
}

function printableRuns(buf, min = 6) {
  const out = []; let cur = '';
  for (const b of buf) { if (b >= 0x20 && b < 0x7f) cur += String.fromCharCode(b); else { if (cur.length >= min) out.push(cur); cur = ''; } }
  if (cur.length >= min) out.push(cur);
  return out.join('\n').slice(0, 2 << 20);
}

// T5463: scan an image's METADATA, not its pixel stream. printableRuns over IDAT / JPEG entropy / VP8 bytes matched a
// KNOWN_PII value by chance (designer 17 Dec 07:19), and deflated text (PNG zTXt/iTXt/iCCP) was never a printable run.
// Returns the text to scan, or null when the container does not parse (caller falls back to printableRuns of the whole file).
// A compressed chunk that does not inflate, or inflates past the cap, refuses (SCAN_UNTESTED): text we cannot read is not clean.
const META_INFLATE_CAP = 8 << 20;
function textRuns(buf, min = 6) {   // UTF-8 aware (Thai names survive), controls and invalid bytes split runs
  const runs = buf.toString('utf8').split(/[\u0000-\u0008\u000e-\u001f\u007f\ufffd]+/).map((s) => s.trim()).filter((s) => s.length >= min);
  // security L1 (T5463): EXIF XP* tags and other Windows fields are UTF-16LE; read both byte alignments, ASCII + Thai only
  const u16 = new RegExp(`[\\u0020-\\u007e\\u0e00-\\u0e7f]{${min},}`, 'g');
  for (const off of [0, 1]) runs.push(...(buf.subarray(off, buf.length - ((buf.length - off) & 1)).toString('utf16le').match(u16) || []));
  return runs.join('\n');
}
function inflateMeta(b) {
  try { return zlib.inflateSync(b, { maxOutputLength: META_INFLATE_CAP }); }
  catch { throw Object.assign(new Error('metadata does not inflate'), { code: 'SCAN_UNTESTED' }); }
}
function pngMeta(buf) {
  const out = []; let p = 8;
  while (p + 12 <= buf.length) {
    const len = buf.readUInt32BE(p), type = buf.toString('latin1', p + 4, p + 8), end = p + 12 + len;
    if (end > buf.length || !/^[A-Za-z]{4}$/.test(type)) return null;
    const d = buf.subarray(p + 8, p + 8 + len); p = end;
    if (type === 'IEND') { out.push(textRuns(buf.subarray(p))); return out.join('\n'); }
    if (type === 'IDAT' || type === 'fdAT') continue;   // pixels
    const z = d.indexOf(0);
    if (type === 'tEXt') out.push(d.toString('latin1').replace(/\0/g, '\n'));
    else if ((type === 'zTXt' || type === 'iCCP') && z >= 0) out.push(d.toString('latin1', 0, z), textRuns(inflateMeta(d.subarray(z + 2)), 1));
    else if (type === 'iTXt' && z >= 0) {
      const flag = d[z + 1], l = d.indexOf(0, z + 3), t = l < 0 ? -1 : d.indexOf(0, l + 1);
      if (t < 0) return null;
      const body = d.subarray(t + 1);
      out.push(d.toString('latin1', 0, z), d.toString('utf8', z + 3, t).replace(/\0/g, '\n'), (flag ? inflateMeta(body) : body).toString('utf8'));
    } else out.push(textRuns(d));
  }
  return null;   // no IEND
}
function jpegMeta(buf) {
  const out = []; let p = 2;
  while (p + 1 < buf.length) {
    if (buf[p] !== 0xff) return null;
    const m = buf[p + 1];
    if (m === 0xff) { p++; continue; }   // fill byte
    if (m === 0xd9) { out.push(textRuns(buf.subarray(p + 2))); return out.join('\n'); }
    if ((m >= 0xd0 && m <= 0xd7) || m === 0x01) { p += 2; continue; }
    if (p + 4 > buf.length) return null;
    const end = p + 2 + buf.readUInt16BE(p + 2);
    if (end > buf.length || end < p + 4) return null;
    if ((m >= 0xe0 && m <= 0xef) || m === 0xfe) out.push(textRuns(buf.subarray(p + 4, end)));   // APPn (EXIF/XMP/ICC) + COM
    p = end;
    if (m === 0xda) {   // entropy-coded scan: skip to the next real marker (FF00 = stuffed byte, FFD0-D7 = restart)
      while (p + 1 < buf.length && !(buf[p] === 0xff && buf[p + 1] !== 0 && !(buf[p + 1] >= 0xd0 && buf[p + 1] <= 0xd7))) p++;
    }
  }
  return null;   // no EOI
}
function riffChunks(buf, p, stop, out) {
  while (p + 8 <= stop) {
    const type = buf.toString('latin1', p, p + 4), len = buf.readUInt32LE(p + 4), end = p + 8 + len;
    if (end > stop || !/^[ -~]{4}$/.test(type)) return false;
    const d = buf.subarray(p + 8, end); p = end + (len & 1);
    if (type === 'VP8 ' || type === 'VP8L' || type === 'ALPH') continue;   // pixels
    if (type === 'ANMF') { if (len < 16 || !riffChunks(buf, end - len + 16, end, out)) return false; continue; }
    out.push(textRuns(d));
  }
  return p >= stop;
}
function webpMeta(buf) {
  const stop = Math.min(8 + buf.readUInt32LE(4), buf.length), out = [];
  if (!riffChunks(buf, 12, stop, out)) return null;
  out.push(textRuns(buf.subarray(stop)));
  return out.join('\n');
}
function imageMeta(buf) {
  const kind = magicType(buf);
  const t = kind === 'png' ? pngMeta(buf) : kind === 'jpg' ? jpegMeta(buf) : kind === 'webp' ? webpMeta(buf) : null;
  return t === null ? null : t.slice(0, 2 << 20);
}

// ---------- §5 lock, hourly cap, ledger ----------
// One holder: O_EXCL lock file with pid + start time. A dead holder (pid gone, or pid reused) is taken over.
function takeLock(cfg, who) {
  const f = path.join(stateDir(cfg), 'dot.lock');
  for (let i = 0; i < 2; i++) {
    try {
      const fd = fs.openSync(f, 'wx', 0o600);
      fs.writeSync(fd, JSON.stringify({ pid: process.pid, start: pidStart(process.pid), who, at: new Date().toISOString() }));
      fs.closeSync(fd);
      return { ok: true, release: () => { try { const h = JSON.parse(fs.readFileSync(f, 'utf8')); if (h.pid === process.pid) fs.unlinkSync(f); } catch {} } };
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      let h = null; try { h = JSON.parse(fs.readFileSync(f, 'utf8')); } catch {}
      if (h && pidStart(h.pid) !== null && pidStart(h.pid) === h.start) return { ok: false, code: 'BUSY', holder: { pid: h.pid, who: h.who, at: h.at } };
      try { fs.renameSync(f, `${f}.stale-${Date.now()}`); } catch {}
    }
  }
  return { ok: false, code: 'BUSY' };
}
function pidStart(pid) { try { return +fs.readFileSync(`/proc/${pid}/stat`, 'utf8').replace(/^.*\) /, '').split(' ')[19]; } catch { return null; } }

function ledgerFile(cfg) { return path.join(stateDir(cfg), 'ledger.jsonl'); }
function ledgerAppend(cfg, row) {
  fs.appendFileSync(ledgerFile(cfg), JSON.stringify({ ts: new Date().toISOString(), ...row }) + '\n', { mode: 0o600 });
}
// Counts every request that reached the browser (sent or attempted) in the last hour; refused-at-gate rows do not count.
function capCheck(cfg, now = Date.now()) {
  let n = 0;
  try {
    for (const l of fs.readFileSync(ledgerFile(cfg), 'utf8').split('\n')) {
      if (!l) continue;
      try { const r = JSON.parse(l); if (r.sent && now - Date.parse(r.ts) < 3600e3) n++; } catch {}
    }
  } catch {}
  const cap = cfg.hourly_cap || 12;
  return n >= cap ? { ok: false, code: 'CAP', n, cap } : { ok: true, n, cap };
}

// ---------- §5 request validation ----------
// The MQTT topic carries the broker-verified username (ACL: a user may write only oracle/dot/request/<itself>).
// from must equal that user, the user must be on the bridge's allowlist, id is our own shape, text bounded.
function validateRequest(topicUser, msg, cfg) {
  if (!msg || typeof msg !== 'object') return { ok: false, code: 'REQ_SHAPE' };
  if (!(cfg.allowed_users || []).includes(topicUser)) return { ok: false, code: 'REQ_USER' };
  if (msg.from !== topicUser) return { ok: false, code: 'REQ_FROM' };
  if (typeof msg.id !== 'string' || !/^[A-Za-z0-9_-]{6,64}$/.test(msg.id)) return { ok: false, code: 'REQ_ID' };
  if (typeof msg.text !== 'string' || !msg.text.trim() || msg.text.length > (cfg.max_text_chars || 8000)) return { ok: false, code: 'REQ_TEXT' };
  if (msg.want_file !== undefined && typeof msg.want_file !== 'boolean') return { ok: false, code: 'REQ_SHAPE' };
  if (msg.files !== undefined && (!Array.isArray(msg.files) || msg.files.length > (cfg.max_files || 4) || msg.files.some((f) => typeof f !== 'string'))) return { ok: false, code: 'REQ_FILES' };
  return { ok: true };
}

// ---------- §3 inbound files: quarantine ----------
// Writes a downloaded buffer into the request's 0700 quarantine dir only if its real type is allowed; never executable.
// T5030 receive: text (valid UTF-8, no NUL) is allowed only when Dot's own file name (the chip's "Download <name>") ends in
// an allowlisted extension; the name picks the extension and nothing else (saved as dot-file-<i>.<ext>, never as the name).
// .json must parse · .svg must be an <svg> document with NO active or external content: refused, never rewritten.
const TEXT_EXT = { txt: 'txt', md: 'md', json: 'json', svg: 'svg' };
const SVG_DOC = /^\s*(<\?xml[^>]*\?>\s*)?(<!--[\s\S]*?-->\s*)*<svg[\s>/]/i;
// security #87 C1 (5 Dec): a deny list missed <x:script> (prefix bound to the svg namespace RAN in Chromium), CSS escapes
// (\75 rl( fetched), image-set( fetched. Elements are now an ALLOWLIST of unprefixed names; any backslash, image-set, src(
// or @import anywhere refuses; any on* attribute (prefixed too); any set/animate whose attributeName contains href.
const SVG_ELEMENTS = new Set(['svg', 'g', 'path', 'rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon', 'text', 'tspan', 'textPath',
  'defs', 'linearGradient', 'radialGradient', 'stop', 'clipPath', 'mask', 'pattern', 'use', 'symbol', 'marker', 'image', 'title', 'desc',
  'style', 'filter', 'metadata']);
const SVG_UNSAFE = [
  /<!DOCTYPE|<!ENTITY/i,                                   // entities = file/URL reads
  /[\s"'/:]on[a-z]+\s*=/i,                                 // event attributes, prefixed ones too (x:onclick)
  /<\s*(set|animate\w*)\b[^>]*attributeName\s*=\s*["']?[^"'\s>]*href/i,
  /@import|image-set|src\(/i,
  /\\/,                                                    // CSS escapes (\75 rl( = url(), @im\port): no backslash at all
];
function svgUnsafe(text) {
  // entities first (&#106;avascript:), so the checks see what a renderer would
  const t = text.replace(/&#x([0-9a-f]+);?/gi, (_, h) => String.fromCodePoint(parseInt(h, 16))).replace(/&#(\d+);?/g, (_, d) => String.fromCodePoint(+d));
  if (SVG_UNSAFE.some((re) => re.test(t))) return true;
  for (const m of t.matchAll(/<\s*([^\s/>!?]+)/g)) if (!(SVG_ELEMENTS.has(m[1]) || /^fe[A-Z]\w*$/.test(m[1]))) return true;   // prefixed = not in the set
  if (/javascript:|vbscript:/i.test(t.replace(/[\s\x00-\x1f]+/g, ''))) return true;
  const okRef = (v) => /^#/.test(v) || /^data:image\/(png|jpe?g|webp|gif);base64,/i.test(v);
  for (const m of t.matchAll(/(?:[\w.-]+:)?href\s*=\s*("([^"]*)"|'([^']*)'|([^\s>]+))/gi)) if (!okRef((m[2] ?? m[3] ?? m[4] ?? '').trim())) return true;
  for (const m of t.matchAll(/url\(\s*(["']?)([^)"']*)\1\s*\)/gi)) if (!okRef(m[2].trim())) return true;
  return false;
}
function quarantineFile(dir, idx, buf, name) {
  const kind = magicType(buf);
  let ext;
  if (kind === 'text') {
    ext = TEXT_EXT[path.extname(String(name || '')).slice(1).toLowerCase()];
    if (!ext) return { ok: false, code: 'IN_TYPE', size: buf.length };
    const text = buf.toString('utf8');
    if (ext === 'json') try { JSON.parse(text); } catch { return { ok: false, code: 'IN_JSON', size: buf.length }; }
    if (ext === 'svg' && svgUnsafe(text)) return { ok: false, code: 'IN_SVG_UNSAFE', size: buf.length };
    if (ext === 'svg' && !SVG_DOC.test(text)) return { ok: false, code: 'IN_SVG', size: buf.length };
  } else ext = { png: 'png', jpg: 'jpg', webp: 'webp', pdf: 'pdf' }[kind];
  if (!ext) return { ok: false, code: 'IN_TYPE', size: buf.length };
  const f = path.join(dir, `dot-file-${idx}.${ext}`);
  fs.writeFileSync(f, buf, { mode: 0o600 });
  return { ok: true, path: f, kind, size: buf.length, sha256: sha256(buf) };
}

module.exports = { EXIT, TYPES, loadConfig, stateDir, sha256, magicType, deniedWhy, checkFile, inRoot, scan, printableRuns, takeLock, pidStart, ledgerAppend, capCheck, validateRequest, quarantineFile, svgUnsafe };
