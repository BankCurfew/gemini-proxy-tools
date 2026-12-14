#!/usr/bin/env node
// Poster CLI v3 — CDP-based ChatGPT DALL-E poster generation
// T1: auto-refresh recovery (page.reload on stall)
// T2: refusal detection (EN+THAI regex, distinct exit code 2)
// T4: config from poster.config.json
// T5: heartbeat during generation (Rule #9)
// Task: gemini-proxy-tools#13

const puppeteer = require('puppeteer-core');
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const { POSTER_IMG_SELECTOR, posterImageKeys, posterImageState, replyImageIdx, newestUnseen, bubbleDrift } = require('./poster-image-matcher');

// ── T4: Config from file ──
const CONFIG_PATH = path.join(__dirname, 'poster.config.json');
const defaults = {
  chatgpt_url: 'https://chatgpt.com',
  brand_chat_id: '6a2e2fee-f228-83ec-a55a-e85f221d620f',
  output_dir: '/mnt/c/Users/mbank/OneDrive/AIA/Posters',
  downloads_dir: '/mnt/c/Users/mbank/Downloads',
  cdp_url: process.env.POSTER_CDP_URL || 'http://localhost:9222',   // POSTER_CDP_URL = tests only (T2801 fake stalled CDP)
  cdp_protocol_timeout: 120000,
  tab_call_timeout_ms: 30000,   // T2753: one silent window on the chat tab before TAB BUSY (busy hidden tab ≥30 s)
  tab_busy_windows: 3,          // T2753: silent windows before giving up with TabBusyError
  render_wait_ms: 900000,       // T2790: wait up to 15 min for a running VideoEditor render-gate before sending
  generation_timeout_ms: 180000,
  poll_interval_ms: 5000,
  stall_threshold_polls: 6,
  max_retries: 1,
  heartbeat_oracle: 'Designer-Oracle',
  brands: {},
};
let cfg = { ...defaults };
try {
  const file = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf-8'));
  cfg = { ...defaults, ...file };
  // T3014: the test knob must beat the file (poster.config.json sets cdp_url, so a test's fake CDP was silently replaced
  // by the real Chrome on :9222)
  if (process.env.POSTER_CDP_URL) cfg.cdp_url = process.env.POSTER_CDP_URL;
} catch {}

// --brand flag: select active brand (normalised to lowercase)
const BRAND_FLAG = (() => {
  const idx = process.argv.indexOf('--brand');
  return idx >= 0 && process.argv[idx + 1] ? process.argv[idx + 1].toLowerCase() : null;
})();

function resolveBrand(slug) {
  if (!slug) return null;
  const key = slug.toLowerCase();
  if (cfg.brands && cfg.brands[key]) return { slug: key, chat_id: cfg.brands[key].chat_id };
  return null;
}

function getActiveBrandChatId() {
  if (!BRAND_FLAG) {
    console.error('\n🚫 ERROR: --brand is required. No unbranded default exists.');
    console.error('   Available brands: ' + Object.keys(cfg.brands || {}).join(', '));
    console.error('   Usage: node poster.js <command> --brand <name>\n');
    process.exitCode = 1;
    process.exit(1);
  }
  const resolved = resolveBrand(BRAND_FLAG);
  if (!resolved) {
    console.error(`\n🚫 ERROR: Brand "${BRAND_FLAG}" not found in config.`);
    console.error('   Available brands: ' + Object.keys(cfg.brands || {}).join(', '));
    console.error(`   To create: node poster.js new-chat --brand ${BRAND_FLAG}\n`);
    process.exitCode = 1;
    process.exit(1);
  }
  return resolved.chat_id;
}

// Commands that don't need --brand
// T4249: the project commands name a ChatGPT Project (--project), not a brand chat
// T4279: create-project names no brand; move-chat checks its --brand itself (refusal with a fix line, before any browser work)
const BRAND_EXEMPT_CMDS = new Set(['help', 'resolve', 'status', 'st', 'images', 'imgs', 'project-files', 'project-instructions', 'create-project', 'move-chat', 'find-chat']);
const currentCmd = process.argv[2];
let BRAND_CHAT_URL;
if (BRAND_EXEMPT_CMDS.has(currentCmd) || !currentCmd) {
  BRAND_CHAT_URL = cfg.chatgpt_url;
} else if (currentCmd === 'new-chat') {           // T2406: new-chat CREATES the brand, so it may not exist yet (--brand still required below)
  BRAND_CHAT_URL = cfg.chatgpt_url;
} else {
  BRAND_CHAT_URL = `${cfg.chatgpt_url}/c/${getActiveBrandChatId()}`;
}
const FORK_CHAT_ID = null; // legacy removed — brands.<slug>.chat_id is the sole source
const FORCE_FLAG = process.argv.includes('--force');
const DRY_RUN = process.argv.includes('--dry-run');

// ── T599: Cross-brand contamination guard ──
// RULE (BoB, 2026-08-17): brand is selected by DESTINATION, not by chat.
//   - Discord posting (news/content of wingman) = iAgencyAIA brand ALWAYS.
//   - WealthBanks brand = wealthbanks.net covers ONLY.
//   The two brands must NEVER cross. If a prompt destined for brand X contains a
//   token that signals brand Y, the send is ABORTED (not warned).
const BRAND_FORBID = {
  iagencyaia: ['wealthbanks', 'prestige white', 'wealth-bank', 'wealthbanks.net', 'wb-'],
  wealthbanks: ['iagencyaia', 'iagency', 'i-agency', '@iagencyaia', 'd31145', 'c8102e', 'discord', '@iagency'],
  // T2775 (แบงค์ order via bob, designer's list): น้อง We / WeWealth Advisory — no iAgency, no AIA red, no WealthBanks, no วิง
  wewealth: ['iagency', '@iagencyaia', 'd31145', 'c8102e', 'wealthbanks', 'น้องวิง', 'วิงแซ่บ'],
  // T3585 (designer ask, dev default 2 Nov): DreamBank = แบงค์'s own social brand — no iAgency, no AIA red, no WealthBanks
  dreambank: ['iagency', 'i-agency', '@iagencyaia', 'd31145', 'c8102e', 'wealthbanks', 'wealthbanks.net', 'wealth-bank', 'prestige white'],
  // T4225 (bob lift 18:39, designer's config note "never iAgencyAIA/WB here"): ACEP-only project chat — no iAgency, no AIA red,
  // no WealthBanks, no other own brand. Keyed by the slug itself (no base_brand in config); a 2nd ACEP chat → base_brand "acep-style"
  'acep-style': ['iagency', 'i-agency', '@iagencyaia', 'd31145', 'c8102e', 'wealthbanks', 'wealthbanks.net', 'wealth-bank', 'prestige white', 'wewealth', 'dreambank'],
  // T5084 (designer ask, Mon 09:30 UAT): Financial Crew (Milk, Lamborghini's images) — no iAgency, no AIA red, no
  // WealthBanks, no WeWealth, no DreamBank, no วิง. Config entry brands.financialcrew (base_brand financialcrew) = designer.
  financialcrew: ['iagency', 'i-agency', '@iagencyaia', 'd31145', 'c8102e', 'wealthbanks', 'wealthbanks.net', 'wealth-bank', 'prestige white', 'wewealth', 'dreambank', 'น้องวิง'],
};
// Canonical brand name each slug must self-declare in a composed prompt.
const BRAND_SELF_NAME = {
  iagencyaia: 'iAgencyAIA',
  wealthbanks: 'WealthBanks',
  wewealth: 'WeWealth',
};
// Destination → the ONLY permitted brand. Enforced by callers choosing --brand.
const DESTINATION_BRAND = {
  discord: 'iagencyaia',      // wingman news/content posters
  wealthbanks_net: 'wealthbanks', // wealthbanks.net covers
};
// T2301/gpt#20: a series slug (e.g. iagencyaia-education) names its brand via brands.<slug>.base_brand.
// Every brand lookup goes through this; keying on the raw slug gave a series an EMPTY forbid list.
function baseBrand(slug) {
  const key = (slug || '').toLowerCase();
  const b = cfg.brands && cfg.brands[key];
  return (b && b.base_brand ? String(b.base_brand) : key).toLowerCase();
}
function assertBrandMatch(brand, prompt) {
  const base = baseBrand(brand);
  const forbid = BRAND_FORBID[base];
  // Fail CLOSED: a brand with no forbid list is not "nothing forbidden", it is "unchecked".
  if (!forbid) {
    return { ok: false, reason: `no cross-brand forbid list for --brand ${brand} (base "${base}"); set brands.${brand}.base_brand to one of: ${Object.keys(BRAND_FORBID).join(', ')}` };
  }
  const lower = (prompt || '').toLowerCase();
  for (const tok of forbid) {
    if (lower.includes(tok)) {
      return { ok: false, reason: `cross-brand token "${tok}" in --brand ${brand} prompt (destination rule: Discord→iAgencyAIA, wealthbanks.net→WealthBanks; brands must not cross)` };
    }
  }
  return { ok: true };
}
// T5169 (admin): a run started for another oracle (lambo-poster.sh sets POSTER_HB_ORACLE) heartbeats under its name,
// so a failed run leaves that oracle's stream open, not Designer's. Unset = the config oracle as before.
function hbOracle() { return process.env.POSTER_HB_ORACLE || cfg.heartbeat_oracle || 'Designer-Oracle'; }
const FEED_LOG = path.join(process.env.HOME || '/home/curfew', '.oracle/feed.log');

function logToFeed(chatId, promptHash, action) {
  const ts = new Date().toISOString().replace('T', ' ').slice(0, 19);
  const oracle = hbOracle();
  const line = `${ts} | ${oracle} | poster.js | ${action} | chat=${chatId} prompt_hash=${promptHash}\n`;
  try { fs.appendFileSync(FEED_LOG, line); } catch {}
}

function promptHash(text) {
  const crypto = require('crypto');
  return crypto.createHash('md5').update(text).digest('hex').slice(0, 8);
}

// ── T7: Build BRAND_TEMPLATE at runtime from DocCon CLAUDE_brand_ci.md ──
const BRAND_CI_PATH = path.join(
  process.env.HOME || '/home/curfew',
  'repos/github.com/BankCurfew/DocCon-Oracle/CLAUDE_brand_ci.md'
);

// ── T7: Load brand template from DocCon CLAUDE_brand_ci.md (Designer's proven template) ──

// T2197/check 12: badge label <-> hex = the series-colour registry (DocCon CLAUDE_daily_news_pipeline_conduct.md,
// mirrored in brand_ci §9). Exact labels, never codes (MB/FND/VRL were retired). Navy pill = fallback for no-series posters.
const TYPE_MAP = {
  atw:        { badge: 'ATW',        name: 'Around The World', icon: 'globe',  colorName: 'blue',   color: '#3b82f6' },
  mb:         { badge: 'MARKET',     name: 'Market Brief',     icon: 'chart',  colorName: 'green',  color: '#16a34a' },
  holdings:   { badge: 'HOLDINGS',   name: 'Fund Holdings',    icon: 'coins',  colorName: 'gold',   color: '#fbbf24' },
  insights:   { badge: 'INSIGHTS',   name: 'Fund Insights',    icon: 'chart',  colorName: 'purple', color: '#8b5cf6' },
  breaking:   { badge: 'BREAKING',   name: 'Breaking',         icon: 'alert',  colorName: 'red',    color: '#dc2626' },
  viral:      { badge: 'VIRAL',      name: 'Viral',            icon: 'fire',   colorName: 'orange', color: '#f97316' },
  motivation: { badge: 'MOTIVATION', name: 'Motivation',       icon: 'flame',  colorName: 'pink',   color: '#ec4899' },
  aia:        { badge: 'AIA',        name: 'AIA Event',        icon: 'star',   colorName: 'teal',   color: '#0d9488' },
  education:  { badge: 'EDUCATION',  name: 'Education',        icon: 'book',   colorName: 'cyan',   color: '#06b6d4' },
  promo:      { badge: 'PROMO',      name: 'Promo',            icon: 'gift',   colorName: 'navy',   color: '#1a1a2e' }, // not a registered series: navy fallback
};
TYPE_MAP.fund = TYPE_MAP.holdings; // old alias: 'fund' was split into HOLDINGS / INSIGHTS (T1701)

const BRAND_SEED = 'Top-right corner: ALWAYS leave it completely empty and clean for our logo overlay. Never draw any logo, wordmark or brand name anywhere in the image. BG: clean bright WHITE, warm and human (never dark, never textured, never off-white paper). Warm realistic hero photo + simple round icons, generous white space. Text colours: navy #1a1a2e, AIA red #D31145 for key Thai words. NO text unless exact Thai text given.';

function loadBrandTemplate() {
  try {
    const ci = fs.readFileSync(BRAND_CI_PATH, 'utf-8');
    // Try to extract canonical template from CLAUDE_brand_ci.md
    const templateMatch = ci.match(/## \d+\. POSTER PROMPT TEMPLATE[^\n]*\n[\s\S]*?```\n([\s\S]*?)```/);
    if (templateMatch) {
      const sectionNum = ci.match(/## (\d+)\. POSTER PROMPT TEMPLATE/)?.[1];
      console.log(`[T7] Brand template loaded from CLAUDE_brand_ci.md §${sectionNum}`);
      return templateMatch[1].trim();
    }
  } catch {}
  // Fallback: Designer's proven template (from thread #17, msg 638)
  console.log('[T7] Using Designer proven template (DocCon section not found yet)');
  return null;
}

const LOADED_TEMPLATE = loadBrandTemplate();

const BRAND_TEMPLATE = LOADED_TEMPLATE || `Generate an image: {TYPE} poster, 9:16 vertical.
Clean white BG, generous spacing, top-right corner left EMPTY for the logo overlay (never draw a logo),
header padding, Asian people.

Badge: {BADGE_CODE} ({BADGE_NAME}) top-left with {BADGE_ICON} icon, {BADGE_COLOR}. Top-right: leave empty (logo is composited later).

Headline ({MOOD}, {ACCENT_COLOR}):
{HEADLINE_TEXT}

Hero: {HERO_DESCRIPTION}

Key data with illustrated icons:
{DATA_ITEMS}

Source line (above footer bar): Source: {SOURCE} | {DATE}

Footer bar (gold #C1A368 bar at absolute bottom, navy #1A2A45 text):
Line 1: WealthBanks | wealthbanks.net
Line 2: PRIVATE WEALTH ADVISORY | {DATE}

{LIGHT_NOTES}. Prestige White palette (ivory #FDFCF9 / gold #C1A368 / navy #1A2A45). NO AIA red. Square 1:1. Generate now.`;

// ── T599: WealthBanks brand template (sourced from WEALTHBANKS-BRAND.md §2/§5/§6) ──
// Prestige White DNA. Square 1:1 article cover. Logo = OVERLAY ONLY (never drawn by DALL-E).
// Contains NO iAgency tokens → passes assertBrandMatch for --brand wealthbanks.
const BRAND_TEMPLATE_WEALTHBANKS = `Generate an image: {TYPE} branded content graphic, SQUARE 1:1 composition 1024x1024 pixels.
Ivory #FDFCF9 background with subtle warm gradient.
Leave TOP-LEFT corner blank/clean for logo overlay (do NOT draw any logo, wordmark, or brand text — logo is composited in post).

Large Thai headline navy #1A2A45 bold:
{HEADLINE_TEXT}

Photo: {HERO_DESCRIPTION}. Right 50% of composition, blending into ivory background with soft gradient. Photo-realistic, warm natural lighting, NOT CGI.

3 gold #C1A368 icon pill cards on left side:
{DATA_ITEMS}

Prestige White palette only (ivory #FDFCF9 / gold #C1A368 / navy #1A2A45). NO numbers NO data NO red.
NO logos NO watermarks NO brand text anywhere in the image.

Source line (above footer bar): Source: wealthbanks.net | {DATE}

Footer bar (gold #C1A368 bar at absolute bottom, navy #1A2A45 text):
Line 1: WealthBanks | wealthbanks.net
Line 2: PRIVATE WEALTH ADVISORY | {DATE}

{LIGHT_NOTES}. Prestige White palette (ivory #FDFCF9 / gold #C1A368 / navy #1A2A45). NO AIA red. Square 1:1. Generate now.`;

// ── T2: Refusal patterns (EN + THAI) ──
const REFUSAL_PATTERNS = [
  /i (?:can't|cannot|am unable to|won't) (?:create|generate|produce|make)/i,
  /(?:violates?|against|contrary to) (?:my |our )?(?:policies?|guidelines?|content policy|terms)/i,
  /(?:not able to|unable to) (?:generate|create|produce|fulfill)/i,
  /this (?:request|prompt) (?:isn't|is not) something I can/i,
  /ไม่สามารถสร้าง/,
  /ขัดต่อนโยบาย/,
  /ไม่สามารถทำตาม/,
  /ไม่เหมาะสม/,
  /ละเมิดนโยบาย/,
  /ฝ่าฝืนข้อกำหนด/,
];

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
// T3141: log a URL as origin+path only (an Access login URL carries a meta token + redirect query)
function shortUrl(u) { try { const x = new URL(u); return x.origin === 'null' ? String(u).slice(0, 80) : x.origin + x.pathname; } catch { return String(u).slice(0, 80); } }

// T2753: per-call bound on the chat tab (TAB BUSY windows, never re-issue a call) — scripts/tab-guard.js
const { TabBusyError, guardTab: guardTabWith } = require('./tab-guard');
const projects = require('./poster-projects');   // T4249
const EXIT_TAB_BUSY = 75;   // T2753: exit codes — 1 error · 2 refused · 3 wrong image · 4 T599 brand ABORT · 75 TAB BUSY (retry)
const guardTab = (page) => guardTabWith(page, { windowMs: cfg.tab_call_timeout_ms, windows: cfg.tab_busy_windows });

// ── T5: Heartbeat ──
function heartbeat(taskId, pct, status) {
  // GR#9 canonical stamp: YYYY-MM-DD HH:MM:SS, Bangkok LOCAL wall-clock.
  // Bangkok is a FIXED +07:00 with NO DST, so we compute it WITHOUT any locale machinery:
  // shift the epoch by +7h and read UTC fields. This removes the ICU dependency entirely —
  // ICU 72 injected U+202F (narrow no-break space) into en-US time formats, so a locale-based
  // stamp can regress silently and the dashboard would drop every HB (original bug). GR#9 forbids
  // date -u only because the dashboard parses feed.log as LOCAL; this still yields Bangkok-local
  // time, just constructed deterministically. Do NOT loosen the parser's replace(" ","T"); that
  // would make DD/MM silently parse as a WRONG date. Fix stays at the emitter. (Designer T621 + addendum 3c95b8c)
  //
  // Doctrine (BoB): fail-closed applies to VERIFIER/CLAIM, not PAYLOAD. HB is observability of the
  // poster job — it must FAIL-VISIBLE: the stamp (payload) always survives, and any break fires a
  // LOUD alert. We never let HB abort the pipeline it observes. So: build the stamp in a try/catch;
  // on failure, fall back to the same locale-independent canonical shape and emit a loud alert line.
  // The only throw is under HB_PIN_TEST (CI) — that is the verifier, where loud failure belongs.
  let ts;
  try {
    const d = new Date(Date.now() + 7 * 3600 * 1000);
    const p = (n) => String(n).padStart(2, '0');
    ts = `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} `
       + `${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}`;
  } catch (e) {
    // Fallback canonical stamp — payload MUST survive. Built from toISOString() of the +7h-
    // shifted Date (single method, independent of the UTC-field getters used above) so a break
    // in one Date accessor cannot take down the fallback too. If even this fails, fall back to a
    // fixed placeholder so the HB write never throws.
    let fb;
    try {
      fb = new Date(Date.now() + 7 * 3600 * 1000).toISOString().slice(0, 19).replace('T', ' ');
    } catch {
      fb = '1970-01-01 00:00:00';
    }
    ts = fb;
    const alert = `${ts} | Echo-Oracle | ${require('os').hostname()} | Alert | Echo-Oracle | heartbeat » ALERT: HB timestamp construction failed, emitted fallback canonical stamp (${JSON.stringify(String(e && e.message))}) — investigate poster.js heartbeat()\n`;
    try { fs.appendFileSync(path.join(process.env.HOME || '/home/curfew', '.oracle/feed.log'), alert); } catch {}
  }
  // Test-only pin (Designer addendum 3c95b8c + BoB doctrine): a loud throw belongs in CI (the
  // verifier), never mid-generation (the payload). Production never throws.
  if (process.env.HB_PIN_TEST) {
    const HB_TS_RE = /^[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2}$/;
    if (!HB_TS_RE.test(ts)) {
      throw new Error(`heartbeat timestamp not GR#9 canonical: ${JSON.stringify(ts)}`);
    }
  }
  const oracle = hbOracle();
  const hostname = require('os').hostname();
  const feedPath = path.join(process.env.HOME || '/home/curfew', '.oracle/feed.log');
  // T3282 (QA N3): the id is usually the CALLING oracle's own ticket. If that oracle already had it open before this
  // run, the stream is theirs: poster's last line keeps their % and says the run ended, it never closes it.
  if (!_inherited.has(taskId)) _inherited.set(taskId, openStreamBefore(feedPath, oracle, taskId));
  const inh = _inherited.get(taskId);
  let runEnded = false;
  if (inh && (pct >= 100 || /^done\b/.test(status))) {
    runEnded = true;
    pct = inh.pct;
    status = `${inh.state ? inh.state + ' ' : ''}poster run ended: ${/^done ended without image/.test(status) ? status.replace(/^done ended without image/, 'no image') : 'image ' + status}`;
  }
  const line = `${ts} | ${oracle} | ${hostname} | Notification | ${oracle} | heartbeat » HB: ${taskId} ${pct}% ${status}` + '\n';
  try { fs.appendFileSync(feedPath, line); } catch {}
  // T3264 (designer 24 Oct): remember which streams are still open, so the exit handler below can close them
  if (runEnded || pct >= 100 || /^done\b/.test(status)) _openHb.delete(taskId); else _openHb.set(taskId, status);
}
// T3282: this oracle's last HB on taskId in the feed tail, if it was still open (<100%, not done) → { pct, state }, else null
function openStreamBefore(feedPath, oracle, taskId) {
  try {
    const fd = fs.openSync(feedPath, 'r');
    const size = fs.fstatSync(fd).size, len = Math.min(size, 2 * 1024 * 1024), buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len); fs.closeSync(fd);
    const tag = `HB: ${taskId} `;
    const lines = buf.toString('utf8').split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      const l = lines[i];
      if (!l.includes(tag) || l.split(' | ')[1] !== oracle) continue;
      const m = l.slice(l.indexOf(tag) + tag.length).match(/^(\d+)% ?(.*)$/);
      if (!m) return null;
      // designer (T3282): keep their GR#9 state word too (working | waiting[:Txxx] | blocked[:Txxx]), not only the %
      const state = (m[2].match(/^(working|waiting|blocked)(:\S+)?(?=\s|$)/) || [''])[0];
      return Number(m[1]) < 100 && !/^done\b/.test(m[2]) ? { pct: Number(m[1]), state } : null;
    }
  } catch {}
  return null;
}
// T3264: a run that ends without an image (refused, timeout, last stall, failed send, T9 fail, SIGINT/SIGTERM via
// process.exit) used to leave its stream at <100% and hb-checker flagged the oracle. Close every still-open id once.
const _openHb = new Map();
const _inherited = new Map();   // T3282: taskId → { pct, state } when the oracle had it open before this run, else null
process.on('exit', (code) => {
  for (const [id, last] of [..._openHb]) heartbeat(id, 100, `done ended without image (exit ${code}, last: ${last})`);
});

let _createdPages = [];
// T3014: how long a send / attach waits for ChatGPT's late-mounting composer (POSTER_COMPOSER_WAIT_MS = tests)
const COMPOSER_WAIT_MS = Number(process.env.POSTER_COMPOSER_WAIT_MS) || 45000;
// T4932: how long attach waits for one file's process_upload_stream 200 (POSTER_ATTACH_WAIT_MS = tests)
const ATTACH_WAIT_MS = Number(process.env.POSTER_ATTACH_WAIT_MS) || 60000;
// T2801 (designer 8 Oct 16:3x, "hangs at connect, no output in 40 s"): during a VideoEditor render the CDP websocket
// attach stalls (dev probe: puppeteer.connect no answer in 60 s while /json/version answered in 2 ms). protocolTimeout
// does not cover the attach, so give connect + pages() a deadline and fail as TAB BUSY (exit 75, nothing sent).
const CONNECT_MS = Number(process.env.POSTER_CONNECT_MS) || 60000;
function connectDeadline(p, what) {
  let t;
  const late = new Promise((_, rej) => { t = setTimeout(() => rej(new TabBusyError(
    `TAB BUSY: Chrome CDP ${what} gave no answer in ${Math.round(CONNECT_MS / 1000)} s (machine loaded or Chrome stalled): nothing sent, retry later`)), CONNECT_MS); });
  return Promise.race([p, late]).finally(() => clearTimeout(t));
}

// T3014 (bob 14 Oct, dev diagnosis Dev-Oracle/output/t3014): poster works in its OWN slot window, never in แบงค์'s.
// browser.pages() attached EVERY tab; background tabs in แบงค์'s window are throttled (Gmail, ChatGPT > 10 s each), so
// connect hit the 60 s deadline → TAB BUSY. Now: ~/.oracle/tools/cdp-window.mjs getWindow(<slot>) (
// GR#5 carve-out; L4, see SLOT) finds its window by window id, never attaching แบงค์'s tabs; the brand chat is opened IN the slot.
// POSTER_SLOT picks another slot · POSTER_CDP_WINDOW = tests only (a fake module, so a test never takes a real slot lock).
// slot L4 (bob DECISION T3014/poster-slot → A, 14 Oct): pinned by แบงค์, so it has a real window even when Windows sees one
// monitor; L2 (designer's) is not pinned yet → minimized → throttled. L2 again once it is pinned (later ticket).
const SLOT = process.env.POSTER_SLOT || 'L4';
const CDP_WINDOW = process.env.POSTER_CDP_WINDOW || path.join(require('os').homedir(), '.oracle/tools/cdp-window.mjs');
let _releaseSlot = null;
async function slotWindow() {
  process.env.CDP_URL = cfg.cdp_url;   // cdp-window.mjs reads it when imported
  const { getWindow } = await import(require('url').pathToFileURL(CDP_WINDOW).href);
  let w;
  try {
    w = await connectDeadline(getWindow(SLOT, { waitLockMs: Math.min(30000, CONNECT_MS / 2), protocolTimeout: cfg.cdp_protocol_timeout }), `slot ${SLOT} window`);
  } catch (e) {
    // another poster run holds the slot: a retry-later, not a broken session (the lock is per slot, one holder)
    if (/is held by pid/.test(e.message)) throw new TabBusyError(`TAB BUSY: CDP slot ${SLOT} is in use by another run (${e.message.split(' · ')[0]}): nothing sent, retry later`);
    throw e;
  }
  _releaseSlot = w.release;
  // T3014 acceptance (designer 14 Oct): with no side display (Windows saw 1 monitor, remote desktop) an unpinned slot is
  // created MINIMIZED, and Chrome throttles a minimized window like a background tab: every evaluate → TAB BUSY after
  // 3×30 s. Say so at once instead (nothing sent).
  if (!w.pinned && !w.bounds) {
    await _releaseSlot(); _releaseSlot = null;
    throw new Error(`🚫 SLOT ${SLOT} HAS NO DISPLAY: Windows reports no side monitor, so its window is minimized (Chrome throttles it): nothing sent\n` +
      `   fix: run with POSTER_SLOT=<a slot pinned in ~/.oracle/state/cdp-slots/layout-bank.json>, or have แบงค์ pin ${SLOT} there`);
  }
  return w;
}

async function connect() {
  const activeChatId = getActiveBrandChatId();   // exits on an unknown brand BEFORE the slot is taken
  const { browser, page } = await slotWindow();
  // T599: ONLY the active brand chat. The slot tab is ours, so it is navigated to that chat, never to another one.
  if (!page.url().includes(activeChatId)) {
    console.log(`[connect] slot ${SLOT} tab at ${shortUrl(page.url())} — opening the brand chat...`);
    await page.goto(`${cfg.chatgpt_url}/c/${activeChatId}`, { waitUntil: 'domcontentloaded', timeout: 30000 }); await sleep(3000); // T2427: domcontentloaded + 3s (networkidle2 hangs on SSE-heavy chats)
    await sleep(3000);
    // Verify navigation reached the target chat — ChatGPT may redirect to home or new chat
    if (!page.url().includes(activeChatId)) {
      throw new Error(
        `🚫 CONNECT FAILED: Navigated to brand chat but landed at ${shortUrl(page.url())}\n` +
        `   Expected URL to contain: ${activeChatId.slice(0, 8)}...\n` +
        `   The chat may have been deleted or the session expired.\n` +
        `   Fix: check the ChatGPT login in the slot ${SLOT} window, or run: node poster.js new-chat --brand ${BRAND_FLAG}`
      );
    }
  }
  // T3141: the session gate's "Tab:" line is whichever ChatGPT tab it probed for cookies, not this one
  console.log(`[connect] send target: slot ${SLOT} brand chat ${activeChatId.slice(0, 8)}… (the session-check Tab line is only the cookie probe)`);
  return { browser, page: guardTab(page) };
}

// new-chat / rename: any ChatGPT page will do → the slot tab, opened at ChatGPT home if it is elsewhere
async function connectAnyChatgptTab() {
  const { browser, page } = await slotWindow();
  if (!page.url().includes('chatgpt.com')) {
    await page.goto(`${cfg.chatgpt_url}/`, { waitUntil: 'domcontentloaded', timeout: 30000 }); await sleep(3000);
  }
  return { browser, page: guardTab(page) };
}

async function cleanupCreatedPages() {
  for (const p of _createdPages) {
    try { if (!p.isClosed()) await p.close(); } catch {}
  }
  _createdPages = [];
}

// ── T6: Brand-chat rotation — open fresh chat when count >= max_chat_images ──
async function getImageCount(page) {
  // POSTER_IMG_SELECTOR covers Generated-alt, blob:, oaidalleapi, AND estuary
  // (new OpenAI CDN: chatgpt.com/backend-api/estuary/content?id=file_*).
  return page.evaluate((sel) => document.querySelectorAll(sel).length, POSTER_IMG_SELECTOR);
}

async function rollBrandChat(page) {
  // Wait for DOM to settle — images load lazily after navigation
  await sleep(2000);
  let count = await getImageCount(page);
  // Verify count is stable (not still loading)
  await sleep(1000);
  const count2 = await getImageCount(page);
  if (count2 > count) count = count2;

  const max = cfg.max_chat_images || 40;

  if (count < max) {
    console.log(`Brand chat: ${count}/${max} images — OK`);
    return false;
  }

  console.log(`Brand chat: ${count}/${max} images — ROTATING to fresh chat...`);
  heartbeat('#13', 2, `roll-brand (${count} images)`);

  await page.goto(`${cfg.chatgpt_url}`, { waitUntil: 'domcontentloaded', timeout: 30000 }); await sleep(3000);
  await sleep(2000);

  // Click "New chat" or navigate to base URL (which opens new chat)
  const newChatUrl = await page.evaluate(() => window.location.href);
  console.log(`New chat opened: ${newChatUrl}`);

  // Re-seed brand kit — T599: must match the ACTIVE brand, never hardcode iAgencyAIA.
  // Cross-brand contamination happened here: rotation re-seeded the WB chat with iAgencyAIA priming.
  const brandSlug = BRAND_FLAG || 'iagencyaia';
  const seedForBrand = {
    iagencyaia: `${BRAND_SEED}\n\nYou are creating posters for iAgencyAIA brand. Always 9:16 vertical. Clean white backgrounds, generous spacing, Asian people. Acknowledge with "Ready for iagencyaia posters."`,
    wealthbanks: `Brand: WealthBanks — Prestige White theme. BG: ivory #FDFCF9. Palette: navy #1A2A45 + gold #C1A368 + bronze. Asian Thai models 30-50, warm natural lighting, NO text in image (CAR-dalle-nav). Asian family/couple planning finances at ivory-warm table. Acknowledge with "Ready for wealthbanks posters."`,
  };
  const primer = seedForBrand[brandSlug] || seedForBrand.iagencyaia;
  await sleep(1000);

  // T2397: shared visible-composer send with read-back + new-turn confirmation.
  if (await sendAndConfirm(page, primer, { label: 'primer' })) {
    await sleep(5000); // Wait for ack
  } else {
    console.error('[primer] brand seed did not land — the rotated chat has no primer');
  }

  console.log('Brand chat rotated + re-seeded.');
  return true;
}

// ── T9: Verify image belongs to THIS prompt's assistant message ──
// T1203: ChatGPT removed data-message-author-role from DOM (nobi found on Dreams 2026-09-01).
// Primary path: scoped assistant-message check. Fallback: pure count-based (estuary direct-poll).
async function readImageKeys(page) {
  return page.evaluate(posterImageKeys, POSTER_IMG_SELECTOR);
}
// T5169: keys + "after the newest user message" — detection reads this, so an old image mounting late is never "new"
let _driftWarned = false;
async function readImageState(page) {
  const st = await page.evaluate(posterImageState, POSTER_IMG_SELECTOR);
  // T5169 N1: once per run, so a drifted selector is seen instead of quietly picking the last image again
  if (!_driftWarned && bubbleDrift(st)) {
    _driftWarned = true;
    console.error(`⚠️  T5169: ${st.length} image(s) but no user message bubble ([data-user-message-bubble]) on the page: picking the LAST image (old rule) · fix: check the bubble selector in poster-image-matcher.js posterImageState`);
  }
  return st;
}

// T2478: was a count check (total > baseline) plus a scoped path that is dead in today's DOM (0 author-role/turn
// nodes, #21). ChatGPT's sliding window keeps the count flat when a new image arrives (6 before = 6 after), so the
// count said "previous generation" → retry → duplicate gen. Now: the newest image's key is not in the pre-send baseline.
async function verifyImageGeneration(page, baselineKeys) {
  const keys = await readImageState(page);
  const hit = newestUnseen(keys, baselineKeys);
  return hit ? { valid: true, idx: hit.idx, key: hit.key, totalCount: keys.length, method: 'key' }
             : { valid: false, reason: replyImageIdx(keys) < 0 ? 'no image under the newest user message (T5169)' : `newest reply image ${keys[replyImageIdx(keys)].key} was already there before the send` };
}

// ── Auto-resize to 1080x1920 (IG Story) — pad on brand canvas, never distort ──
function resizeToIG(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return filePath;

  const outPath = filePath.replace(/\.png$/, '-1080x1920.png');

  try {
    // Scale to fit within 1080x1920 maintaining aspect ratio, then pad with brand BG color
    // argv, no shell: the name carries the `generate <type>` prefix (security CHANGE on #69, T4249)
    execFileSync('convert', [filePath, '-resize', '1080x1920', '-gravity', 'center', '-background', '#FFFFFF', '-extent', '1080x1920', outPath], { timeout: 15000 });

    if (fs.existsSync(outPath)) {
      const size = Math.round(fs.statSync(outPath).size / 1024);
      // Replace original with resized
      fs.renameSync(outPath, filePath);
      console.log(`  Resized → 1080x1920 (${size}KB, padded on #FFFFFF)`);
      return filePath;
    }
  } catch (e) {
    console.error(`  Resize failed: ${e.message} — delivering original`);
  }
  return filePath;
}

// ── T8: QA gate — verify exact 1080x1920 + file size ──
// T5169: dims false = raw source art (gen raw keeps its own size, never resized) → size check only
// bob B (7 Dec 20:28): only Lamborghini's financialcrew raw source art; raw on any other brand keeps the full QA
function qaChecksDims(type, brand) {
  return !(type === 'raw' && baseBrand(brand) === 'financialcrew');
}
function qaGate(filePath, { dims = true } = {}) {
  if (!filePath || !fs.existsSync(filePath)) {
    return { pass: false, reason: 'file not found' };
  }

  const stats = fs.statSync(filePath);
  const sizeKB = Math.round(stats.size / 1024);
  const minSize = cfg.qa_min_size_kb || 50;

  if (sizeKB < minSize) {
    return { pass: false, reason: `file too small: ${sizeKB}KB (min ${minSize}KB)` };
  }

  if (!dims) {
    console.log(`QA PASS: ${sizeKB}KB (raw: source size kept, no 1080x1920 check)`);
    return { pass: true, sizeKB };
  }

  // Check dimensions via ImageMagick identify
  try {
    const dims = execFileSync('identify', ['-format', '%wx%h', filePath], { timeout: 5000 }).toString().trim();   // argv, no shell (T4249)
    if (dims !== '1080x1920') {
      return { pass: false, reason: `wrong dimensions: ${dims} (required: 1080x1920)` };
    }
    console.log(`QA PASS: ${sizeKB}KB, 1080x1920`);
    return { pass: true, sizeKB, dimensions: dims };
  } catch {
    // identify not available — pass on size alone
    console.log(`QA PASS: ${sizeKB}KB (dimensions not verified)`);
    return { pass: true, sizeKB };
  }
}

// T2167: ChatGPT's send button is now <button type="submit" aria-label="Send"> inside the composer form, with no
// data-testid (probed 2026-09-24, read-only). None of the old selectors matched, so new-chat never sent its seed and
// waited 45s for a /c/<id> that could not appear. One helper for every send site; returns the path that clicked
// (or null) so callers can fail loudly instead of waiting on a URL.
async function clickSend(page) {
  await installComposerFinder(page);
  return page.evaluate(() => {
    // T2397: search inside the composer's own form — a project page carries other forms/textareas.
    const composer = window.__posterComposer();
    const scope = (composer && composer.closest('form')) || document;
    const known = scope.querySelector('button[data-testid="send-button"], button[data-testid="composer-send-button"], '
      + 'button[aria-label="Send prompt"], button[aria-label="Send message"], button[aria-label="Send"]');
    if (known && !known.disabled) { known.click(); return 'send-button'; }
    const submit = scope.querySelector('button[type="submit"]:not([disabled])');
    if (submit) { submit.click(); return 'form-submit'; }
    const form = composer ? composer.closest('form, div[class*="composer"]') : null;
    if (form) {
      for (const b of form.querySelectorAll('button:not([disabled])')) {
        // gpt#20: an attachment chip renders as <button aria-label="Remove <file>"> with an svg — never click it
        if (/^(Remove|Add files)/i.test(b.getAttribute('aria-label') || '')) continue;
        if (b.querySelector('svg') || b.querySelector('path')) { b.click(); return 'svg-fallback'; }
      }
    }
    // T3507: a Stop button where Send should be = the page thinks a reply is still generating (30 Oct L4: stale since the
    // 09:06 reply, server said finished). A synthetic Enter is ignored there, so 3 runs "sent" nothing; refuse instead.
    if (scope.querySelector('button[aria-label="Stop"], button[aria-label*="Stop generating"], button[data-testid="stop-button"]')) return null;
    if (composer) { composer.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true })); return 'enter-key'; }
    return null;
  });
}

// T2397 (30/9): '#prompt-textarea' is gone — the composer is div.ProseMirror[contenteditable] with no id — and a
// project page also holds 3 hidden <textarea>s. The old selector list took the first match in document order, so the
// prompt could go into a hidden textarea and the send never landed. Only a VISIBLE element counts, ProseMirror first.
const COMPOSER_FINDER_SRC = `window.__posterComposer = () => {
  const visible = (e) => e && e.getClientRects().length > 0 && getComputedStyle(e).visibility !== 'hidden';
  const sels = ['div.ProseMirror[contenteditable="true"]', '#prompt-textarea', 'div[contenteditable="true"]',
                'textarea[data-id]', 'form textarea'];
  for (const s of sels) for (const e of document.querySelectorAll(s)) if (visible(e)) return e;
  return null;
};
window.__posterComposerText = () => {
  const el = window.__posterComposer();
  if (!el) return null;
  return (el.tagName === 'TEXTAREA' ? el.value : el.innerText || '').replace(/\\s+/g, ' ').trim();
};
// USER turns only. 30/9 probe: none of data-message-author-role / conversation-turn-* / data-message-id / article exist on
// today's DOM; a sent message renders as [data-user-message-bubble=true] inside [data-content-search-unit-key$=":user"].
window.__posterTurns = () => Math.max(
  document.querySelectorAll('[data-user-message-bubble="true"]').length,
  document.querySelectorAll('[data-content-search-unit-key$=":user"]').length,
  document.querySelectorAll('[data-message-author-role="user"]').length,
  document.querySelectorAll('[data-turn="user"]').length);
// T2398: busy = a stop button or a 'still writing' notice. NOT 'Loading chats' / 'Loading older messages…' — those
// stay on screen indefinitely (sidebar + lazy history), so waiting on them never ends (probe 30/9).
// T2398: text of the newest user message — confirms a send even when older turns are unmounted (count stays flat).
window.__posterLastUser = () => {
  const b = document.querySelectorAll('[data-user-message-bubble="true"]');
  return b.length ? (b[b.length - 1].innerText || '').replace(/\\s+/g, ' ').trim() : '';
};
// T2398 atw: id of the newest user message. Text is NOT identity: locked-template prompts share a long identical head,
// so last night's turn matched the first 60 chars and a dropped send read as 'confirmed (no resend)'.
window.__posterLastUserId = () => {
  const b = document.querySelectorAll('[data-user-message-bubble="true"]');
  const holder = b.length ? b[b.length - 1].closest('[data-chatgpt-search-message-ids], [data-message-id]') : null;
  return holder ? (holder.getAttribute('data-chatgpt-search-message-ids') || holder.getAttribute('data-message-id') || '') : '';
};
window.__posterBusy = () => !!document.querySelector('button[data-testid="stop-button"], button[aria-label*="Stop"]')
  || [...document.querySelectorAll('[role=alert], [role=status]')].some((e) => /still (writing|generating)/i.test(e.innerText || ''));`;

async function installComposerFinder(page) {
  await page.evaluate(COMPOSER_FINDER_SRC);
}

const normText = (s) => String(s || '').replace(/\s+/g, ' ').trim();
// T2398 S1: ChatGPT clips a long user bubble to ~1.7k chars and appends '… Show more', so a sent prompt read as
// "not landed" and got resent (3x on S1, 30/9). Identity is the NEW message id (checked by callers); the text only has
// to be this prompt's visible start: strip the clip marker, then the shown part must be a prefix of the prompt.
const CLIP_RE = /\s*(?:…|\.\.\.)?\s*(?:Show more|แสดงเพิ่มเติม|ดูเพิ่มเติม)\s*$/i;
const sameText = (shown, want) => {
  const raw = normText(shown), b = normText(want);
  const clipped = CLIP_RE.test(raw);
  const a = normText(raw.replace(CLIP_RE, '')).replace(/…$/, '').trim();
  if (!a) return false;
  if (a === b) return true;
  if (!b.startsWith(a)) return false;
  return clipped ? a.length >= Math.min(200, b.length) : a.length >= b.length * 0.9;
};
const lastUser = (page) => page.evaluate(() => ({ id: window.__posterLastUserId(), text: window.__posterLastUser() }))
  .catch(() => ({ id: '', text: '' }));

// T3507 (designer gen-45/45b, 30 Oct): DOM signals lie right after a reload. The turn count starts at 0 before the chat
// renders (0 → 5 = the 5 turns already there) and the URL can change with no conversation on the server; both read as
// 'confirmed' and the prompt landed nowhere. Ground truth = ChatGPT's own copy of the chat: read-only GETs from inside
// the tab (same origin, the page's own session). Landed = a user message with this text, created at/after sinceMs.
// { checked: false } = the server could not be read (no token, HTTP error, wrong origin): callers fall back to the DOM hints.
// security T3507 SHOULD 1+2: the text compare runs INSIDE the page (no message text of any chat comes back to Node) and
// only on the ChatGPT origin (POSTER_CHATGPT_ORIGIN overrides it for the local fake in test/t3507-server-confirm).
const CHATGPT_ORIGIN = process.env.POSTER_CHATGPT_ORIGIN || 'https://chatgpt.com';
async function serverLanded(page, text, sinceMs) {
  const r = await page.evaluate(async (sinceSec, want, origin) => {
    try {
      if (location.origin !== origin) return { checked: false, why: 'not the ChatGPT origin' };
      const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();
      const w = norm(want);
      const same = (x) => { const a = norm(x); return !!a && (a === w || (w.startsWith(a) && a.length >= w.length * 0.9)); };
      const s = await (await fetch('/api/auth/session')).json();
      if (!s || !s.accessToken) return { checked: false, why: 'no session token' };
      const H = { Authorization: `Bearer ${s.accessToken}` };
      const m = location.pathname.match(/\/c\/([0-9a-f-]{36})/);
      let ids = m ? [m[1]] : [];
      if (!ids.length) {   // brand-new chat whose URL has not switched yet: the chats touched since the send
        const l = await fetch('/backend-api/conversations?offset=0&limit=3&order=updated', { headers: H });
        if (!l.ok) return { checked: false, why: `conversations ${l.status}` };
        ids = ((await l.json()).items || []).filter((c) => Date.parse(c.update_time) / 1000 >= sinceSec).map((c) => c.id);
      }
      let landed = false;
      for (const id of ids) {
        const d = await fetch(`/backend-api/conversation/${id}`, { headers: H });
        if (!d.ok) return { checked: false, why: `conversation ${d.status}` };
        for (const n of Object.values((await d.json()).mapping || {})) {
          const msg = n && n.message;
          if (msg && msg.author && msg.author.role === 'user' && (msg.create_time || 0) >= sinceSec
            && same(((msg.content && msg.content.parts) || []).filter((x) => typeof x === 'string').join(' '))) landed = true;
        }
      }
      return { checked: true, landed };
    } catch (e) { return { checked: false, why: String(e).slice(0, 80) }; }
  }, Math.floor(sinceMs / 1000) - 5, text, CHATGPT_ORIGIN).catch((e) => ({ checked: false, why: String(e).slice(0, 80) }));
  return { checked: !!r.checked, landed: !!r.checked && !!r.landed, why: r.why || '' };
}

// Type into the visible composer and READ IT BACK. Returns { ok, kind, reason }. A mismatch is a failure, never a send.
async function fillComposer(page, text) {
  // Chrome restarts leave the ChatGPT tabs hidden (visibilityState=hidden); input and send misbehave there.
  await page.bringToFront().catch(() => {});
  await installComposerFinder(page);
  // T2398 S2: a chat can open with an unsent draft already in the composer (designer's S2 held 2382 chars), and the
  // editor clear below left it there: draft + paste = 2x text. So clear first and READ BACK EMPTY; if the editor clear
  // did not take, clear with real keys; if text is still there, refuse (never paste on top of a draft).
  const left = await clearComposer(page);
  if (left === null) return { ok: false, kind: null, reason: 'no visible composer' };
  if (left > 0) return { ok: false, kind: null, reason: `composer not cleared: ${left} chars of an old draft still there` };
  const kind = await page.evaluate((t) => {
    const el = window.__posterComposer();
    if (!el) return null;
    el.focus();
    if (el.tagName === 'TEXTAREA') {
      const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
      if (set) set.call(el, t); else el.value = t;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      return 'textarea';
    }
    const dt = new DataTransfer();
    dt.setData('text/plain', t);
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
    if (normText(el.innerText).length < 5) document.execCommand('insertText', false, t);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    return el.classList.contains('ProseMirror') ? 'prosemirror' : 'contenteditable';

    function normText(s) { return String(s || '').replace(/\s+/g, ' ').trim(); }
  }, text);
  if (!kind) return { ok: false, kind: null, reason: 'no visible composer' };
  await sleep(400);
  const got = await page.evaluate(() => window.__posterComposerText());
  const want = normText(text);
  const head = want.slice(0, 60);
  const ok = !!got && got.startsWith(head) && Math.abs(got.length - want.length) <= Math.max(10, want.length * 0.05);
  return ok ? { ok, kind } : { ok, kind, reason: `composer read-back mismatch: want ${want.length} chars "${head.slice(0, 30)}…", got ${got ? got.length : 0} chars "${(got || '').slice(0, 30)}…"` };
}

// Empty the composer and return how many chars are left (0 = empty, null = no composer).
async function clearComposer(page) {
  const len = () => page.evaluate(() => { const t = window.__posterComposerText(); return t === null ? null : t.length; });
  let left = await len();
  if (!left) return left;
  await page.evaluate(() => {
    const el = window.__posterComposer();
    el.focus();
    if (el.tagName === 'TEXTAREA') {
      const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
      if (set) set.call(el, ''); else el.value = '';
      el.dispatchEvent(new Event('input', { bubbles: true }));
      return;
    }
    // ProseMirror: clear through the editor (select all + delete), never textContent='' which desyncs its state.
    document.execCommand('selectAll', false, null);
    document.execCommand('delete', false, null);
  });
  await sleep(200);
  left = await len();
  if (!left) return left;
  const handle = await page.evaluateHandle(() => window.__posterComposer());
  await handle.asElement()?.click().catch(() => {});
  await page.keyboard.down('Control'); await page.keyboard.press('KeyA'); await page.keyboard.up('Control');
  await page.keyboard.press('Backspace');
  await sleep(300);
  left = await len();
  console.error(`[composer] editor clear left an old draft; cleared with keys, ${left} chars left`);
  return left;
}

// T2790 (bob → A): VideoEditor render-gate (gates + CapCut export) loads the machine until แบงค์'s Chrome stalls: caught live
// 8 Oct 09:50, ChatGPT tab evaluate 47-59 s during a render vs 20 ms between runs. render-gate marks each run with
// ~/.oracle/state/render-gate.d/<pid>; before any send we wait while a marker's pid is alive, then give up with exit 75.
// Waiting happens BEFORE the composer is touched, so a give-up sends nothing. Dead-pid markers (a killed run) are ignored.
const RENDER_DIR = process.env.POSTER_RENDER_DIR || path.join(process.env.HOME || '/home/curfew', '.oracle/state/render-gate.d');
function liveRenders() {
  let names = [];
  try { names = fs.readdirSync(RENDER_DIR); } catch { return []; }
  return names.filter((n) => {
    const pid = Number(n); if (!Number.isInteger(pid) || pid <= 1) return false;
    try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
  });
}
async function waitRenderIdle(label) {
  const maxMs = Number(process.env.POSTER_RENDER_WAIT_MS) || cfg.render_wait_ms;
  let live = liveRenders();
  if (!live.length) return;
  console.log(`[${label}] VideoEditor render-gate running (pid ${live.join(',')}): waiting up to ${Math.round(maxMs / 60000)} min before sending (T2790)`);
  const deadline = Date.now() + maxMs;
  while (Date.now() < deadline) {
    await sleep(Math.min(10000, maxMs / 10));
    live = liveRenders();
    if (!live.length) { console.log(`[${label}] render-gate finished, sending`); return; }
  }
  throw new TabBusyError(`TAB BUSY: VideoEditor render-gate still running after ${Math.round(maxMs / 1000)} s (pid ${live.join(',')}): nothing sent, retry later`);
}

// Fill → read back → send → prove a NEW user turn appeared (or the chat URL changed, for a brand-new chat).
// T3507 (31 Oct 09:28-09:30 L4, designer gen-916b/c; same as 30 Oct): a Stop button stayed where Send should be for 20+
// minutes after the last reply had finished, and it survived page.reload, so every send was refused (no-send-control).
// The server is ground truth: if the chat's current node is a FINISHED assistant turn (end_turn, nothing in_progress)
// at least STALE_STOP_MIN_S old, the Stop is stale → click it once (what clearing the tab by hand did, 30 + 31 Oct).
// Server busy or unreadable → leave the Stop alone (a real generation is never cancelled). In-page, like serverLanded:
// only {checked, idle, ageSec} comes back to Node, no message text.
const STALE_STOP_MIN_S = 15;
const STOP_SEL = 'form button[aria-label="Stop"], button[data-testid="stop-button"], button[aria-label="Stop streaming"], button[aria-label="Stop generating"]';
async function serverIdle(page) {
  const r = await page.evaluate(async (origin) => {
    try {
      if (location.origin !== origin) return { checked: false, why: 'not the ChatGPT origin' };
      const m = location.pathname.match(/\/c\/([0-9a-f-]{36})/);
      if (!m) return { checked: false, why: 'no conversation in the URL' };
      const s = await (await fetch('/api/auth/session')).json();
      if (!s || !s.accessToken) return { checked: false, why: 'no session token' };
      const d = await fetch(`/backend-api/conversation/${m[1]}`, { headers: { Authorization: `Bearer ${s.accessToken}` } });
      if (!d.ok) return { checked: false, why: `conversation ${d.status}` };
      const j = await d.json();
      const nodes = Object.values(j.mapping || {}).map((n) => n && n.message).filter(Boolean);
      if (nodes.some((x) => x.status === 'in_progress')) return { checked: true, idle: false, why: 'a message is in_progress' };
      const cur = j.current_node && j.mapping && j.mapping[j.current_node] && j.mapping[j.current_node].message;
      if (!cur) return { checked: false, why: 'no current node' };
      const ageSec = Math.round(Date.now() / 1000 - (cur.update_time || cur.create_time || 0));
      const idle = cur.author && cur.author.role === 'assistant' && cur.status === 'finished_successfully' && cur.end_turn === true;
      return { checked: true, idle: !!idle, ageSec, why: idle ? '' : `current node ${cur.author && cur.author.role}/${cur.status}/end_turn=${cur.end_turn}` };
    } catch (e) { return { checked: false, why: String(e).slice(0, 80) }; }
  }, CHATGPT_ORIGIN).catch((e) => ({ checked: false, why: String(e).slice(0, 80) }));
  return { checked: !!r.checked, idle: !!r.checked && !!r.idle, ageSec: r.ageSec, why: r.why || '' };
}
async function clearStaleStop(page, label) {
  if (!(await page.$(STOP_SEL).catch(() => null))) return false;
  const srv = await serverIdle(page);
  if (!srv.idle || !(srv.ageSec >= STALE_STOP_MIN_S)) {
    console.error(`[${label}] Stop shows and the server is not proven idle (${srv.checked ? srv.why || `last turn ${srv.ageSec}s old` : 'unreadable: ' + srv.why}) — leaving it`);
    return false;
  }
  const btn = await page.$(STOP_SEL).catch(() => null);
  if (!btn) return false;
  await btn.click().catch(() => {});
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && (await page.$(STOP_SEL).catch(() => null))) await sleep(250);
  const gone = !(await page.$(STOP_SEL).catch(() => null));
  console.error(`[${label}] stale Stop (server idle, last turn finished ${srv.ageSec}s ago) → clicked Stop once: ${gone ? 'cleared' : 'STILL SHOWS'} (T3507)`);
  return gone;
}

async function sendAndConfirm(page, text, opts = {}) {
  const label = opts.label || 'send';
  await waitRenderIdle(label);
  await installComposerFinder(page);
  // T3014 (designer 14 Oct, new-chat 2/2 "no visible composer"): ChatGPT mounts the composer late (fresh home page, long
  // image chat). Wait until it is there and idle BEFORE the first attempt, not only after a reload; a ready page passes at once.
  await clearStaleStop(page, label);   // T3507 31 Oct: before the composer wait, which would sit 45 s on a stale Stop
  if (!(await waitChatReady(page, COMPOSER_WAIT_MS))) console.error(`[${label}] composer not ready after ${Math.round(COMPOSER_WAIT_MS / 1000)} s — trying anyway`);
  const before = await lastUser(page); // newest user message BEFORE any attempt: the reload check must see a NEW one
  const sentAt = Date.now();          // T3507: the server check after a reload looks for this text created since here
  const first = await sendOnce(page, text, opts);
  if (first === 'confirmed') return true;
  if (first === 'no-composer-text') return false; // read-back refused: nothing was sent, retrying would not help
  // T2790 (bob GO): Send stayed disabled on a tab that ALREADY went silent in this run (TAB BUSY windows) = a stalled tab,
  // not the T2398 local 'still writing' state. Reload + resend there made it worse (S1 8 Oct: reload never finished,
  // 'no visible composer', 'id unreadable'). Fail loud with exit 75: nothing was sent, the draft stays in the composer and
  // the next run clears + refills it (fillComposer), so a retry can never double-send.
  if (first === 'send-disabled' && (page.__tabSilentWindows || 0) > 0) {
    throw new TabBusyError(`TAB BUSY: tab stalled in this run (${page.__tabSilentWindows} silent window(s)) and Send stayed disabled — NOT reloading/resending; nothing was sent, retry later`);
  }
  // T2398: a tab can be stuck in a local "ChatGPT is still writing" state (send refused, no new turn). Reload, wait
  // until the chat is ready, and only resend if our message is NOT already the newest user turn (never double-send).
  console.error(`[${label}] retrying once after reload (${first})`);
  await page.reload({ waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
  await installComposerFinder(page).catch(() => {});
  await clearStaleStop(page, label);   // T3507 31 Oct: the stale Stop survived the reload
  await waitChatReady(page, COMPOSER_WAIT_MS);   // T3014 Editor: the same knob as the first-attempt wait
  await installComposerFinder(page);
  const now = await lastUser(page);
  if (now.id && now.id !== before.id && sameText(now.text, text)) {
    console.log(`[${label}] confirmed after reload: newest user message ${now.id.slice(0, 8)} is new since the send and is this text (no resend)`);
    return true;
  }
  const srv = await serverLanded(page, text, sentAt);   // T3507: the DOM may not have rendered yet; never resend what the server has
  if (srv.landed) { console.log(`[${label}] confirmed after reload: the server has this message (no resend)`); return true; }
  console.error(`[${label}] after reload: not proven landed (newest id ${now.id ? (now.id === before.id ? 'unchanged' : 'new but other text') : 'unreadable'}) -> resend`);
  const second = await sendOnce(page, text, opts);
  if (second === 'confirmed') return true;
  console.error(`[${label}] NOT CONFIRMED after reload + resend (${second}) — chat may be locked; open it in Chrome to check`);
  return false;
}

async function waitChatReady(page, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await installComposerFinder(page).catch(() => {});
    const ready = await page.evaluate(() => !!window.__posterComposer() && !window.__posterBusy()).catch(() => false);
    if (ready) return true;
    await sleep(1000);
  }
  return false;
}

// One attempt. Returns 'confirmed' | 'no-composer-text' | 'send-disabled' | 'no-send-control' | 'no-new-turn'.
async function sendOnce(page, text, { label = 'send', timeoutMs = 20000, waitEnabledMs = 150000 } = {}) {  // T2406: 150s for send-button wait (was 60s; designer measured 60s stall after chat switch, recovered with reload)
  await installComposerFinder(page);
  const before = await page.evaluate(() => window.__posterTurns());
  const lastBefore = await lastUser(page);
  const urlBefore = page.url();
  const fill = await fillComposer(page, text);
  if (!fill.ok) { console.error(`[${label}] NOT SENT — ${fill.reason}`); return 'no-composer-text'; }
  // gpt#20: with an image attached, Send stays disabled until the upload finishes.
  const enabled = await waitSendEnabled(page, waitEnabledMs);
  if (enabled === 'timeout') { console.error(`[${label}] send button stayed disabled ${waitEnabledMs / 1000}s`); return 'send-disabled'; }
  const sentAt = Date.now();
  const via = await clickSend(page);
  console.log(`[${label}] composer=${fill.kind} send via ${via || 'NOTHING — no send control found'}`);
  if (!via && await page.evaluate(() => !!document.querySelector('form button[aria-label="Stop"], button[data-testid="stop-button"]')).catch(() => false))
    console.error(`[${label}] a Stop button shows where Send should be: the page thinks a reply is still generating — not sending (T3507)`);
  if (!via) return 'no-send-control';
  // T3507: a new newest-user id with this text (DOM) or this text on the server = landed. A rising turn count or a
  // changed URL is only a hint to ask the server; it confirms on its own only when the server cannot be read.
  const deadline = Date.now() + timeoutMs;
  let nextServer = Date.now() + 3000, warned = false;
  while (Date.now() < deadline) {
    await sleep(500);
    await installComposerFinder(page).catch(() => {});
    const now = await page.evaluate(() => window.__posterTurns()).catch(() => before);
    const last = await lastUser(page);
    const byText = !!last.id && last.id !== lastBefore.id && sameText(last.text, text);
    if (byText) { console.log(`[${label}] confirmed: newest user turn is this message`); return 'confirmed'; }
    const hint = now > before ? `new turn (${before} → ${now})` : page.url() !== urlBefore ? 'chat url changed' : '';
    if (hint || Date.now() >= nextServer) {
      nextServer = Date.now() + 3000;
      const srv = await serverLanded(page, text, sentAt);
      if (srv.landed) { console.log(`[${label}] confirmed: the server has this message${hint ? ` (${hint})` : ''}`); return 'confirmed'; }
      if (!srv.checked && hint) {
        console.error(`[${label}] server check unavailable (${srv.why}) — falling back to the DOM hint`);
        console.log(`[${label}] confirmed: ${hint} (DOM only)`);
        return 'confirmed';
      }
      if (srv.checked && hint && !warned) { warned = true; console.error(`[${label}] ${hint} but the server has no such message yet — not confirmed`); }
    }
  }
  console.error(`[${label}] no new turn within ${timeoutMs / 1000}s after send (turns stayed ${before})`);
  return 'no-new-turn';
}

async function sendPrompt(page, prompt) {
  // T2397: visible composer only, read back before send, and a new turn must appear after it.
  if (!(await sendAndConfirm(page, prompt, { label: 'send' }))) {
    console.error('ERROR: prompt did not land in ChatGPT (see line above)');
    return false;
  }
  console.log('Prompt sent. Waiting for DALL-E generation...');
  return true;
}

// `prompt` / `send` CLI command → exit code. T599: cross-brand content = ABORT (4), never sent.
async function promptCmd(page, raw, brand, send = sendPrompt) {
  const bc = assertBrandMatch(brand, raw);
  if (!bc.ok) {
    console.error(`\n🚫 ABORT (T599): ${bc.reason}`);
    console.error(`   --brand ${brand} prompt must NOT contain cross-brand content.`);
    return 4;
  }
  // T4443: NOT SENT / no new turn = 1, so a chained `wait` + download never runs on an old image
  return (await send(page, raw)) ? 0 : 1;
}

async function waitSendEnabled(page, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const state = await page.evaluate(() => {
      const b = document.querySelector('button[data-testid="send-button"], button[data-testid="composer-send-button"], '
        + 'button[aria-label="Send prompt"], button[aria-label="Send message"], button[aria-label="Send"]');
      return b ? (b.disabled ? 'disabled' : 'enabled') : 'absent';
    });
    if (state !== 'disabled') return state;
    await sleep(500);
  }
  return 'timeout';
}

// ── gpt#20: attach / reply / log (design-by-conversation, T2300 §4.3a) ──
const ATTACH_EXT = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif']);

// The CDP browser is แบงค์'s Windows Chrome: a Linux path handed to setFileInputFiles gives a chip that says
// "Upload failed" with no network request, and the message then goes out without the image (probed 27/9).
// Hand Windows Chrome the \\wsl.localhost\... form of the path.
async function browserPath(page, f) {
  const onWindows = await page.evaluate(() => navigator.userAgent.includes('Windows'));
  if (!onWindows) return f;
  // argv, not a shell: `$(...)` in a file name must not run (security LOW on #68, T4249)
  try { return execFileSync('wslpath', ['-w', f], { encoding: 'utf-8' }).trim(); } catch { return f; }
}

// T5321 (designer 13 Dec, mascot chat, slot L4, 2 stalls "no upload request left the page"): the brand chat now renders TWO
// composer forms (4 file inputs each) and the first one is hidden (0x0); the first-match pick handed the file to the hidden
// form, which uploads nothing. A fresh chat has one form, so it never showed there. Pick an input of a VISIBLE form;
// if no form has a size (nothing measurable) keep the old first-match pick.
async function composerFileInput(page) {
  const cands = [];
  for (const h of await page.$$('form input[type="file"]')) {
    const m = await h.evaluate((e) => {
      const r = e.closest('form').getBoundingClientRect();
      return { vis: r.width > 0 && r.height > 0, img: e.getAttribute('accept') === 'image/*' };
    }).catch(() => ({ vis: false, img: false }));
    cands.push({ h, ...m });
  }
  const vis = cands.filter((c) => c.vis);
  const pool = vis.length ? vis : cands;
  return (pool.find((c) => c.img) || pool[0] || {}).h || null;
}

// Success = one 200 from /backend-api/files/process_upload_stream per file (the upload finished server-side).
// The "Remove <file>" button is NOT a success signal: it renders on a failed chip too.
async function attachFiles(page, files) {
  // T3014 (designer 14 Oct, 3 fails "no file input"): ChatGPT mounts the composer form late on a long image chat (probe: no
  // form at all, then 4 file inputs minutes later, no click needed). Wait for it instead of checking once.
  await page.waitForSelector('form input[type="file"]', { timeout: COMPOSER_WAIT_MS }).catch(() => null);
  const input = await composerFileInput(page);
  if (!input) { console.error(`🚫 attach: no file input in the composer after ${Math.round(COMPOSER_WAIT_MS / 1000)} s (chat still loading, or ChatGPT changed the composer)`); return false; }
  let processed = 0;
  // T4932: an upload is 3 legs: POST /backend-api/files (create) → PUT <cdn>/raw (bytes) → POST .../process_upload_stream.
  // Each leg seen is kept per file, so a stall says which leg it stopped at (the bare "0/2" said nothing, 2 Dec).
  let legs = [];
  const leg = (r) => {
    const u = r.url().replace(/\?.*$/, '');
    if (/\/backend-api\/files\/process_upload_stream$/.test(u)) return 'process_upload_stream';
    if (/\/backend-api\/files$/.test(u)) return 'files';
    if (/\/raw$/.test(u) && r.method() === 'PUT') return 'PUT';
    return null;
  };
  const onReq = (r) => { const l = leg(r); if (l) legs.push(`${l} sent`); };
  const onRes = (r) => {
    const l = leg(r.request());
    if (l) legs.push(`${l} ${r.status()}`);
    if (l === 'process_upload_stream' && r.status() === 200) processed++;
  };
  page.on('request', onReq);
  page.on('response', onRes);
  try {
    const names = files.map((f) => path.basename(f));
    // T2913: the composer input has no `multiple`, so uploadFile(a, b) throws "Multiple file uploads only work with
    // <input type=file multiple>". One file per call, each waited to its 200, re-querying the input (React re-mounts it).
    for (let k = 0; k < files.length; k++) {
      const inp = k === 0 ? input : await composerFileInput(page);
      if (!inp) { console.error(`🚫 attach: file input gone after ${k}/${files.length} uploads`); return false; }
      legs = [];
      await inp.uploadFile(await browserPath(page, files[k]));
      const deadline = Date.now() + ATTACH_WAIT_MS;
      while (Date.now() < deadline) {
        const failed = await page.evaluate(() => {
          const box = document.querySelector('[data-composer-attachments]');
          return !!box && /Upload failed/i.test(box.innerText || '');
        });
        if (failed) { console.error(`🚫 attach: ChatGPT shows "Upload failed" for ${names[k]}`); return false; }
        if (processed >= k + 1) break;
        await sleep(500);
      }
      if (processed < k + 1) {
        const vis = await page.evaluate(() => document.visibilityState).catch(() => '?');
        const done = new Set(legs.map((x) => x.split(' ')[0]));
        const seen = ['files', 'PUT', 'process_upload_stream'].map((l) => done.has(l) ? legs.filter((x) => x.startsWith(l + ' ')).pop() : `${l}: none`);
        console.error(`🚫 attach: ${processed}/${files.length} uploads finished after ${Math.round(ATTACH_WAIT_MS / 1000)}s`);
        console.error(legs.length
          ? `   stalled on ${names[k]} · ${seen.join(' → ')} · tab visibility=${vis}`
          : `   stalled on ${names[k]} · no upload request left the page (the input did not take the file) · tab visibility=${vis}`);
        return false;
      }
    }
    for (const n of names) console.log(`[attach] uploaded ${n}`);
    return true;
  } finally { page.off('request', onReq); page.off('response', onRes); }
}

// T5322 (designer 13 Dec): `attach` with no message leaves the file staged in the composer, and the draft is shared by every
// tab of the profile, so the next prompt in that chat carries it. Remove the visible composer's chips ("Remove <file>" buttons,
// probed tools/t5321/chip-probe-run1.txt) one per pass and read back; returns how many are left (0 = clear).
async function clearAttachments(page) {
  await page.waitForSelector('form input[type="file"]', { timeout: COMPOSER_WAIT_MS }).catch(() => null);
  const removeOne = () => page.evaluate(() => {
    const form = [...document.querySelectorAll('form')].find((f) => { const r = f.getBoundingClientRect(); return r.width > 0 && r.height > 0; });
    const btn = form && form.querySelector('[data-composer-attachments] button[aria-label^="Remove "]');
    if (!btn) return null;
    const label = btn.getAttribute('aria-label'); btn.click(); return label;
  });
  const left = () => page.evaluate(() => {
    const form = [...document.querySelectorAll('form')].find((f) => { const r = f.getBoundingClientRect(); return r.width > 0 && r.height > 0; });
    return form ? form.querySelectorAll('[data-composer-attachments] button[aria-label^="Remove "]').length : -1;
  });
  for (let pass = 0; pass < 20; pass++) {
    const label = await removeOne();
    if (!label) break;
    console.log(`[attach --clear] ${label}`);
    await sleep(500);
  }
  return left();
}

async function attachCmd(page, args) {
  if (args[0] === '--clear') {
    if (DRY_RUN) { console.log('[dry-run] would remove every staged attachment from the composer'); return; }
    const n = await clearAttachments(page);
    if (n === 0) console.log('[attach --clear] composer has 0 staged attachments');
    else { console.error(`🚫 attach --clear: ${n < 0 ? 'no visible composer' : `${n} attachment(s) still staged`}`); process.exitCode = 1; }
    return;
  }
  const files = [];
  while (args.length && ATTACH_EXT.has(path.extname(args[0]).toLowerCase()) ) files.push(path.resolve(args.shift()));
  const message = args.join(' ').trim();
  if (!files.length) { console.error('Usage: poster.js attach <image> [<image>...] [message] --brand <name>'); process.exitCode = 1; return; }
  for (const f of files) {
    if (!fs.existsSync(f)) { console.error(`🚫 attach: file not found: ${f}`); process.exitCode = 1; return; }
    const mb = fs.statSync(f).size / 1048576;
    if (mb > 20) { console.error(`🚫 attach: ${path.basename(f)} is ${mb.toFixed(1)} MB (>20 MB)`); process.exitCode = 1; return; }
  }
  // T599: the brand guard covers file names and the message, not only prompts
  const bc = assertBrandMatch(BRAND_FLAG, files.map((f) => path.basename(f)).join(' ') + ' ' + message);
  if (!bc.ok) { console.error(`\n🚫 ABORT (T599): ${bc.reason}`); process.exitCode = 4; return; }
  if (DRY_RUN) { console.log(`[dry-run] would attach ${files.map((f) => path.basename(f)).join(', ')}${message ? ' + send message' : ''}`); return; }

  // T2913: compare the newest turn's key, not the count: ChatGPT unmounts old turns in long chats, so the count
  // can stay flat while the new turn is there (designer 11 Oct: send confirmed, image came, exit 1 "no new turn").
  const beforeTurns = await readTurns(page); const before = beforeTurns.length;
  const beforeKey = before ? beforeTurns[before - 1].key : null;
  if (!(await attachFiles(page, files))) { process.exitCode = 1; return; }
  if (!message) {
    console.log('[attach] staged only — the next `prompt` sends it with the text');
    return;
  }
  if (!(await sendPrompt(page, message))) { process.exitCode = 1; return; }
  logToFeed(getActiveBrandChatId(), promptHash(message + files.join(',')), 'attach-send');
  // Read back: a new turn whose user side carries the image(s)
  const deadline = Date.now() + 20000;
  let turn = null;
  while (Date.now() < deadline) {
    const turns = await readTurns(page);
    const last = turns[turns.length - 1];
    if (last && (last.key ? last.key !== beforeKey : turns.length > before)) { turn = last; if (turn.userImages.length >= files.length) break; }
    await sleep(1000);
  }
  if (!turn) { console.error('🚫 attach: sent, but no new turn appeared within 20s'); process.exitCode = 1; return; }
  console.log(`[attach] sent · turn ${turn.key || before + 1} · user images on turn: ${turn.userImages.length}/${files.length}`);
  if (turn.userImages.length < files.length) { console.error('⚠️  attach: the turn shows fewer images than attached — check the chat'); process.exitCode = 1; }
}

async function replyCmd(page, args) {
  const wait = args.includes('--wait');
  const timeoutMs = 180000;
  const deadline = Date.now() + timeoutMs;
  let last = null; let stable = 0;
  for (;;) {
    const turns = await readTurns(page);
    const t = [...turns].reverse().find((x) => x.hasAssistant) || null;
    const streaming = await isStreaming(page);
    const snapshot = t ? t.assistant + '|' + t.assistantImages.length : '';
    if (!wait) { last = t; break; }
    stable = (!streaming && snapshot === (last && last._snap)) ? stable + 1 : 0;
    last = t && Object.assign(t, { _snap: snapshot });
    if (stable >= 2) break;
    if (Date.now() > deadline) { console.error(`⚠️  reply: still changing after ${timeoutMs / 1000}s — printing what is there`); break; }
    await sleep(2000);
  }
  if (!last) { console.error('reply: no assistant message in this chat'); process.exitCode = 1; return; }
  if (last.assistant) console.log(last.assistant);
  else console.log('(no text in the last reply)');
  if (last.assistantImages.length) console.log(`[reply] + ${last.assistantImages.length} generated image(s) — use \`images\` / \`download\``);
  if (!wait && (await isStreaming(page))) console.error('⚠️  reply: ChatGPT is still writing — rerun with --wait for the full text');
}

async function logCmd(page, outPath) {
  if (!outPath) { console.error('Usage: poster.js log <out.md> --brand <name>'); process.exitCode = 1; return; }
  const turns = await readTurns(page);
  const url = page.url();
  const lines = [
    `# ChatGPT conversation log — ${BRAND_FLAG}`, '',
    `- chat: ${url}`, `- title: ${await page.title()}`, `- saved: ${new Date().toISOString()}`, `- turns: ${turns.length}`, '',
  ];
  const imgLine = (i) => `  - ${i.id}${i.alt ? ` — ${i.alt}` : ''}${i.w ? ` (${i.w}x${i.h})` : ''}`;
  turns.forEach((t, n) => {
    lines.push(`## Turn ${n + 1}`, '', '### User', '', t.user || '_(no text)_', '');
    if (t.userImages.length) lines.push('Attached images:', ...t.userImages.map(imgLine), '');
    lines.push('### ChatGPT', '', t.hasAssistant ? (t.assistant || '_(no text)_') : '_(no reply yet)_', '');
    if (t.assistantImages.length) lines.push('Generated images:', ...t.assistantImages.map(imgLine), '');
  });
  fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
  fs.writeFileSync(outPath, lines.join('\n'));
  const nImg = turns.reduce((a, t) => a + t.assistantImages.length, 0);
  const nAtt = turns.reduce((a, t) => a + t.userImages.length, 0);
  console.log(`[log] ${turns.length} turns · ${nAtt} attached · ${nImg} generated → ${path.resolve(outPath)}`);
}

// ── T2: Read last assistant message ──
// gpt#20 (2026-09-27): ChatGPT dropped data-message-author-role. A conversation is now a list of
// [data-turn-key] blocks, each holding one exchange: the user text in [data-user-message-bubble], an
// sr-only <h4 data-conversation-role="assistant"> header, then the reply in div[data-markdown-text-style]
// (probed read-only on the live brand chat). Before this, all three selector paths below returned '' so
// checkRefusal() in waitForImage() was reading an empty string. readTurns() is the one DOM reader;
// images are assigned to the user or assistant side by document position relative to that header.
async function readTurns(page) {
  return page.evaluate((imgSel) => {
    const clean = (s) => (s || '').replace(/\n?…\n?Show (more|less)\s*$/, '').trim();
    const imgInfo = (i) => {
      const src = i.currentSrc || i.src || '';
      const m = src.match(/[?&]id=(file[-_][A-Za-z0-9]+)/) || src.match(/(file[-_][A-Za-z0-9]{8,})/);
      return { id: m ? m[1] : (src.startsWith('blob:') ? 'blob' : src.slice(0, 60)), alt: (i.alt || '').slice(0, 60), w: i.naturalWidth || 0, h: i.naturalHeight || 0 };
    };
    const turns = [...document.querySelectorAll('[data-turn-key]')];
    if (turns.length) {
      return turns.map((t) => {
        const u = t.querySelector('[data-user-message-bubble]');
        const hdr = t.querySelector('[data-conversation-role="assistant"]');
        const isAfterHdr = (el) => hdr && (hdr.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING);
        const md = [...t.querySelectorAll('div[data-markdown-text-style]')]
          .filter((e) => !e.parentElement.closest('div[data-markdown-text-style]'));
        const imgs = [...t.querySelectorAll('img')].filter((i) => (i.naturalWidth || i.width || 0) >= 64 || i.matches(imgSel));
        return {
          key: t.getAttribute('data-turn-key'),
          user: clean(u ? u.innerText : ''),
          userImages: imgs.filter((i) => !isAfterHdr(i)).map(imgInfo),
          hasAssistant: !!hdr,
          assistant: md.map((e) => e.innerText.trim()).join('\n\n'),
          assistantImages: imgs.filter((i) => isAfterHdr(i) && i.matches(imgSel)).map(imgInfo),
        };
      });
    }
    // Legacy DOM: one element per message with data-message-author-role
    const out = [];
    for (const m of document.querySelectorAll('[data-message-author-role]')) {
      const role = m.getAttribute('data-message-author-role');
      const text = (m.innerText || '').trim();
      const images = [...m.querySelectorAll('img')].map(imgInfo);
      if (role === 'user') out.push({ key: null, user: clean(text), userImages: images, hasAssistant: false, assistant: '', assistantImages: [] });
      else if (role === 'assistant') {
        if (!out.length || out[out.length - 1].hasAssistant) out.push({ key: null, user: '', userImages: [], hasAssistant: false, assistant: '', assistantImages: [] });
        const t = out[out.length - 1];
        t.hasAssistant = true;
        t.assistant = [t.assistant, text].filter(Boolean).join('\n\n');
        t.assistantImages.push(...[...m.querySelectorAll(imgSel)].map(imgInfo));
      }
    }
    return out;
  }, POSTER_IMG_SELECTOR);
}

async function isStreaming(page) {
  return page.evaluate(() => !!document.querySelector(
    'button[data-testid="stop-button"], button[aria-label="Stop streaming"], button[aria-label="Stop generating"], button[aria-label^="Stop"]'));
}

async function getLastAssistantMsg(page) {
  const turns = await readTurns(page);
  for (let i = turns.length - 1; i >= 0; i--) {
    if (turns[i].hasAssistant) return turns[i].assistant.slice(0, 500);
  }
  return '';
}

function checkRefusal(text) {
  for (const pat of REFUSAL_PATTERNS) {
    if (pat.test(text)) {
      return { refused: true, reason: text.slice(0, 200) };
    }
  }
  return { refused: false };
}

// ── T1+T2+T5+T9: Wait with stable baseline, recovery, refusal detection, heartbeat ──
async function waitForImage(page, taskId, timeoutMs, opts) {
  opts = opts || {};
  timeoutMs = timeoutMs || cfg.generation_timeout_ms;
  const startTime = Date.now();
  const stablePolls = cfg.stall_stable_polls || 3;

  // T9: After refresh, wait for stable baseline before counting
  let lastCount;
  if (opts.stabilize) {
    console.log('  Stabilizing baseline...');
    let stableCount = 0;
    let prevCount = -1;
    for (let i = 0; i < stablePolls + 2; i++) {
      await sleep(cfg.poll_interval_ms);
      const c = await getImageCount(page);
      if (c === prevCount) stableCount++;
      else stableCount = 0;
      prevCount = c;
      if (stableCount >= stablePolls) break;
    }
    lastCount = prevCount;
    console.log(`  Baseline stabilized at ${lastCount} images`);
  } else {
    lastCount = await getImageCount(page);
  }

  // T2478: detection = the newest image's key is not in the baseline (taken before the send by the caller; the
  // standalone `wait` command passes none, so "now" is its baseline as before). The count only drives the stall check.
  const baselineKeys = opts.baseline || new Set(await readImageKeys(page));
  let stallPolls = 0;
  let lastMsgText = '';
  let pollNum = 0;

  heartbeat(taskId || '#13', 5, 'generation-started');

  while (Date.now() - startTime < timeoutMs) {
    await sleep(cfg.poll_interval_ms);
    pollNum++;
    const elapsed = Math.round((Date.now() - startTime) / 1000);
    const pct = Math.min(90, Math.round((elapsed / (timeoutMs / 1000)) * 90));

    // T5: heartbeat every 6 polls (~30s)
    if (pollNum % 6 === 0) {
      heartbeat(taskId || '#13', pct, `waiting ${elapsed}s`);
    }

    const status = await page.evaluate((imgSel) => {
      const imgs = document.querySelectorAll(imgSel);
      // T1203: broaden streaming detection — don't scope to data-message-author-role
      // which ChatGPT may remove. Check global streaming indicators + progress bars.
      const thinking = document.querySelector(
        '[class*="thinking"], [class*="streaming"], [class*="result-streaming"],' +
        '[class*="progress"], [data-testid*="streaming"],' +
        '[data-message-author-role="assistant"] [class*="result-streaming"]'
      );
      return { imgCount: imgs.length, isThinking: !!thinking };
    }, POSTER_IMG_SELECTOR);

    const hit = newestUnseen(await readImageState(page), baselineKeys);
    if (hit) {
      console.log(`\nImage generated! (${elapsed}s, ${hit.key.slice(0, 16)}…)`);
      heartbeat(taskId || '#13', 95, 'image-detected');
      return { ok: true };
    }

    // T2: Check for refusal
    const msgText = await getLastAssistantMsg(page);
    if (msgText && msgText !== lastMsgText && !status.isThinking) {
      lastMsgText = msgText;
      const refusal = checkRefusal(msgText);
      if (refusal.refused) {
        console.log(`\nREFUSED: ${refusal.reason}`);
        heartbeat(taskId || '#13', 0, 'refused');
        return { ok: false, refused: true, reason: refusal.reason };
      }
    }

    // T1: Stall detection — flat count for too long
    if (!status.isThinking && elapsed > 30) {   // reaching here = no new key (a flat OR shifted count is not progress)
      stallPolls++;
    } else {
      stallPolls = 0;
    }

    if (stallPolls >= cfg.stall_threshold_polls) {
      console.log(`\nSTALL detected (${stallPolls} flat polls, ${elapsed}s). Auto-refreshing...`);
      heartbeat(taskId || '#13', pct, 'stall-refresh');
      return { ok: false, stalled: true };
    }

    if (status.isThinking) {
      process.stdout.write(`\r  Generating... ${elapsed}s`);
    } else if (elapsed > 10) {
      process.stdout.write(`\r  Waiting... ${elapsed}s (${status.imgCount} images, stall:${stallPolls}/${cfg.stall_threshold_polls})`);
    }
  }

  console.log('\nTIMEOUT: No new image after', Math.round(timeoutMs / 1000), 's');
  heartbeat(taskId || '#13', 0, 'timeout');
  return { ok: false, timeout: true };
}

async function listImages(page) {
  // Filter INSIDE the browser context (page.evaluate) using POSTER_IMG_SELECTOR so
  // estuary CDN images are detected here too. globalIdx = index in the FULL img
  // NodeList, which downloadImage() uses to locate the element (document.querySelectorAll('img')[globalIdx]).
  return page.evaluate((sel) => {
    const all = Array.from(document.querySelectorAll('img'));
    return all
      .map((img, i) => ({ img, i }))
      .filter(({ img }) => img.matches(sel))
      .map(({ img, i }) => ({
        globalIdx: i,
        w: img.naturalWidth || img.width,
        h: img.naturalHeight || img.height,
        alt: (img.alt || '').substring(0, 50),
        src: (img.src || '').substring(0, 80),
        hasAlt: !!(img.alt && img.alt.startsWith('Generated'))
      }));
  }, POSTER_IMG_SELECTOR);
}

// T4307 (wb 16 Nov): connect() navigates (domcontentloaded + 3 s) and ChatGPT renders the generated blob: images later
// (wb measured up to ~45 s), so ONE listImages right after nav returned [] → "No large images found" with 2 images in
// the chat. Poll until something is listed and every listed image has decoded (w > 0), or the deadline: then return
// whatever is listed (possibly []).
async function listImagesSettled(page, { timeoutMs = 45000, intervalMs = 1000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let imgs = [];
  for (let first = true; ; first = false) {
    imgs = await listImages(page);
    if (imgs.length && imgs.every((i) => i.w > 0)) return imgs;
    if (Date.now() >= deadline) return imgs;
    if (first) console.log(`Waiting for the chat's images to render (up to ${Math.round(timeoutMs / 1000)}s)...`);
    await sleep(intervalMs);
  }
}

// T5169 (#98): no index = the image of the NEWEST reply (after the newest user message), not the last image on the page:
// a Project chat holds a hidden copy of the conversation and mounts older images late, so "last" was an old one.
// Polls until that reply's image is listed and decoded; -1 at the deadline = the newest reply has no image.
async function newestReplyImage(page, { timeoutMs = 45000, intervalMs = 1000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (let first = true; ; first = false) {
    const imgs = await listImages(page), st = await readImageState(page);
    const idx = st.length === imgs.length ? replyImageIdx(st) : -1;
    if (idx >= 0 && imgs[idx].w > 0) return { imgs, idx };
    if (Date.now() >= deadline) return { imgs, idx: -1 };
    if (first) console.log(`Waiting for the newest reply's image to render (up to ${Math.round(timeoutMs / 1000)}s)...`);
    await sleep(intervalMs);
  }
}

async function downloadImage(page, prefix, indexArg) {
  const dateStr = new Date().toISOString().slice(0, 10);
  let dalleImgs, targetIdx;
  if (indexArg !== undefined) {
    dalleImgs = await listImagesSettled(page);
    targetIdx = parseInt(indexArg);
  } else {
    ({ imgs: dalleImgs, idx: targetIdx } = await newestReplyImage(page));
    if (targetIdx < 0 && dalleImgs.length) {
      console.error('ERROR: the newest reply has no image (T5169: older images are not taken) · fix: wait for the reply, or name one: download <prefix> <index>');
      dalleImgs.forEach((img, i) => console.log(`  [${i}] ${img.w}x${img.h} ${img.alt || img.src}`));
      return null;
    }
  }
  if (!dalleImgs.length) {
    console.error('ERROR: No large images found');
    return null;
  }

  if (targetIdx < 0 || targetIdx >= dalleImgs.length) {
    console.error(`ERROR: index ${targetIdx} out of range (0-${dalleImgs.length - 1})`);
    dalleImgs.forEach((img, i) => console.log(`  [${i}] ${img.w}x${img.h} ${img.alt || img.src}`));
    return null;
  }

  const target = dalleImgs[targetIdx];
  const suffix = dalleImgs.length > 1 ? `-${targetIdx + 1}of${dalleImgs.length}` : '';
  const dest = path.join(cfg.output_dir, `${prefix || 'poster'}-${dateStr}${suffix}.png`);
  fs.mkdirSync(path.dirname(dest), { recursive: true });

  console.log(`Downloading image [${targetIdx}] ${target.w}x${target.h}...`);
  const globalIdx = target.globalIdx;

  // Method 1: Fetch image src
  try {
    const imgData = await page.evaluate(async (gIdx) => {
      const imgs = document.querySelectorAll('img');
      const img = imgs[gIdx];
      if (!img || !img.src) return null;
      try {
        const resp = await fetch(img.src, { credentials: 'include' });
        if (!resp.ok) return null;
        const blob = await resp.blob();
        return new Promise((resolve) => {
          const reader = new FileReader();
          reader.onloadend = () => resolve(reader.result.split(',')[1]);
          reader.readAsDataURL(blob);
        });
      } catch { return null; }
    }, globalIdx);

    if (imgData) {
      fs.writeFileSync(dest, Buffer.from(imgData, 'base64'));
      const size = Math.round(fs.statSync(dest).size / 1024);
      if (size > 10) {
        console.log(`SAVED: ${dest} (${size}KB) [${targetIdx + 1}/${dalleImgs.length}]`);
        return dest;
      }
      console.log('Fetch returned small file, trying fallback...');
    }
  } catch (e) {
    console.log('Fetch failed:', e.message);
  }

  // Method 2: Screenshot element
  try {
    const allImgs = await page.$$('img');
    if (allImgs[globalIdx]) {
      await allImgs[globalIdx].scrollIntoView();
      await sleep(1000);
      await allImgs[globalIdx].screenshot({ path: dest });
      const size = Math.round(fs.statSync(dest).size / 1024);
      if (size > 10) {
        console.log(`SAVED: ${dest} (${size}KB) [${targetIdx + 1}/${dalleImgs.length}]`);
        return dest;
      }
    }
  } catch (e) {
    console.log('Screenshot failed:', e.message);
  }

  // Method 3: Canvas fallback
  try {
    const imgData = await page.evaluate((gIdx) => {
      const img = document.querySelectorAll('img')[gIdx];
      if (!img) return null;
      const canvas = document.createElement('canvas');
      canvas.width = img.naturalWidth;
      canvas.height = img.naturalHeight;
      canvas.getContext('2d').drawImage(img, 0, 0);
      try { return canvas.toDataURL('image/png').split(',')[1]; }
      catch { return null; }
    }, globalIdx);

    if (imgData) {
      fs.writeFileSync(dest, Buffer.from(imgData, 'base64'));
      const size = Math.round(fs.statSync(dest).size / 1024);
      if (size > 10) {
        console.log(`SAVED: ${dest} (${size}KB) [${targetIdx + 1}/${dalleImgs.length}]`);
        return dest;
      }
    }
  } catch (e) {
    console.log('Canvas failed:', e.message);
  }

  console.error('ERROR: Download failed for image', targetIdx);
  return null;
}

async function downloadAll(page, prefix) {
  const dalleImgs = await listImagesSettled(page);
  if (!dalleImgs.length) { console.error('No images found'); return; }
  console.log(`Downloading ${dalleImgs.length} images...`);
  for (let i = 0; i < dalleImgs.length; i++) {
    await downloadImage(page, prefix, i);
  }
  console.log(`\nDone: ${dalleImgs.length} images saved to ${cfg.output_dir}`);
}

// ── T1+T6+T8+T9: Generate with rotation, recovery, verification, QA gate ──
async function generate(page, type, brief, taskId) {
  const dateStr = new Date().toLocaleDateString('th-TH', { day: 'numeric', month: 'short', year: 'numeric' });

  // ── SAFEGUARD: Brand gate — --brand is mandatory, gen must be in correct brand chat ──
  const currentUrl = page.url();
  const activeChatId = getActiveBrandChatId(); // exits if no --brand
  console.log(`[brand] Resolved: --brand ${BRAND_FLAG} → chat_id ${activeChatId}`);

  const brandCfg = cfg.brands[BRAND_FLAG];
  if (!currentUrl.includes(brandCfg.chat_id)) {
    console.error(`\n🚫 BLOCKED: Current chat is not the ${BRAND_FLAG} brand chat.`);
    console.error(`   Expected: ${brandCfg.chat_id.slice(0, 8)}...`);
    console.error(`   Current: ${currentUrl}\n`);
    process.exitCode = 4;
    return;
  }

  // ── SAFEGUARD: Warning for chats with >20 images ──
  const imgCount = await getImageCount(page);
  if (imgCount > 20 && !FORCE_FLAG) {
    console.error('\n⚠️  WARNING: Chat has ' + imgCount + ' images — this looks like an active chat.');
    console.error('   Use --force to proceed, or fork first.\n');
    process.exitCode = 4;
    return;
  }

  // ── SAFEGUARD: --dry-run ──
  if (DRY_RUN) {
    const chatId = currentUrl.match(/\/c\/([a-f0-9-]+)/)?.[1] || 'unknown';
    console.log('\n🔍 DRY RUN — would generate but not sending:');
    console.log('   Chat ID: ' + chatId);
    console.log('   Image count: ' + imgCount);
    console.log('   Type: ' + type);
    console.log('   Brief: ' + (brief || '(none)').slice(0, 80));
    console.log('   Fork ID: ' + (FORK_CHAT_ID || 'NOT SET — would be blocked'));
    return;
  }

  // T6: Pre-flight rotation check
  await rollBrandChat(page);

  // T10: raw type = TESTING ONLY warning
  if (type === 'raw') {
    console.log('\n⚠️  WARNING: "raw" type is TESTING ONLY — not for deliverables.');
    console.log('   Deliverables must use atw/mb/fund (composed through BRAND_TEMPLATE).');
    console.log('   This image will NOT pass brand-consistency gate.\n');
  }

  let prompt;
  if (type === 'raw') {
    prompt = brief;
  } else {
    const tm = TYPE_MAP[type] || { badge: type.toUpperCase(), name: type, icon: 'star', colorName: 'navy', color: '#1a1a2e' };
    // T599: select brand template by --brand (destination rule)
    const brandTpl = baseBrand(BRAND_FLAG) === 'wealthbanks' ? BRAND_TEMPLATE_WEALTHBANKS : BRAND_TEMPLATE;
    prompt = brandTpl
      .replace('{TYPE}', type)
      .replace('{BADGE_CODE}', tm.badge)
      .replace('{BADGE_NAME}', tm.name)
      .replace('{BADGE_ICON}', tm.icon)
      .replace('{BADGE_COLOR}', `${tm.colorName} ${tm.color} pill`)
      .replace('{BADGE}', `${tm.badge} (${tm.name})`)
      .replace('{DATE}', dateStr)
      .replace('{MOOD}', 'professional')
      .replace('{ACCENT_COLOR}', 'NAVY DARK BLUE #1a1a2e, key words in RED #D31145')
      .replace('{HEADLINE_TEXT}', brief)
      .replace('{HEADLINE}', brief)
      .replace('{HERO_DESCRIPTION}', brief)
      .replace('{HERO}', brief)
      .replace('{DATA_ITEMS}', '')
      .replace('{CARDS}', '')
      .replace('{COLOR_NOTES}', 'Clean white theme')
      .replace('{LIGHT_NOTES}', 'Light Prestige White theme')
      .replace('{SOURCE}', baseBrand(BRAND_FLAG) === 'wealthbanks' ? 'wealthbanks.net' : 'iAgencyAIA');
  }

  // T2478: keys taken ONCE, before the first send, and kept across retries — they survive a reload, so after a
  // stall-refresh an image that landed while the count looked flat is found instead of being generated again.
  let baselineKeys = null;
  let lastStalled = false;
  for (let attempt = 0; attempt <= cfg.max_retries; attempt++) {
    if (attempt > 0) {
      console.log(`\nRetry ${attempt}/${cfg.max_retries}...`);
    }

    const beforeCount = (await listImages(page)).length;
    if (!baselineKeys) baselineKeys = new Set(await readImageKeys(page));
    console.log(`Generating ${type} poster (attempt ${attempt + 1}, baseline: ${beforeCount} images)...`);
    // chat id first: the T599 abort below logs it (it used to be declared after, so every block crashed with a TDZ
    // ReferenceError, the BLOCKED feed line was never written and exit 4 became 1 — T2406 30/9)
    const chatId = page.url().match(/\/c\/([a-f0-9-]+)/)?.[1] || 'unknown';
    // T599 SAFEGUARD: cross-brand prompt assertion — ABORT if prompt carries another brand's tokens.
    const brandCheck = assertBrandMatch(BRAND_FLAG, prompt);
    if (!brandCheck.ok) {
      console.error(`\n🚫 ABORT (T599): ${brandCheck.reason}`);
      console.error(`   --brand ${BRAND_FLAG} prompt must NOT contain cross-brand content. Fix the prompt or use the correct --brand.`);
      logToFeed(chatId, promptHash(prompt), `gen:${type}:BLOCKED-crossbrand`);
      process.exitCode = 4;
      return null;
    }
    // T2478: after a stall-refresh, look for the image before re-sending (the reloaded page mounts its messages lazily)
    let landed = null;
    if (lastStalled) {
      for (let i = 0; i < 8 && !landed; i++) { await sleep(2000); landed = newestUnseen(await readImageState(page), baselineKeys); }
      console.log(landed ? `Image had already landed (${landed.key.slice(0, 16)}…) — not re-sending` : 'No new image after reload — re-sending');
    }
    let result;
    if (landed) {
      result = { ok: true };
    } else {
      // SAFEGUARD: log chat_id + prompt_hash before every send
      logToFeed(chatId, promptHash(prompt), `gen:${type}`);
      const sent = await sendPrompt(page, prompt);
      if (!sent) return null;

      // T9: after refresh/retry, stabilize baseline
      const stabilize = attempt > 0;
      result = await waitForImage(page, taskId, null, { stabilize, baseline: baselineKeys });
    }
    lastStalled = !!result.stalled;

    if (result.ok) {
      // T9: Verify image is from THIS prompt's response
      const verification = await verifyImageGeneration(page, baselineKeys);
      if (!verification.valid) {
        console.log(`\nT9 MISMATCH: ${verification.reason}`);
        if (attempt < cfg.max_retries) {
          console.log('Image belongs to previous generation — retrying...');
          lastStalled = true;   // T2478: look for a late-mounting image before re-sending, same as after a stall
          heartbeat(taskId || '#13', 50, 'T9-mismatch-retry');
          continue;
        }
        console.error('T9 FAIL: downloaded image is not from this prompt');
        process.exitCode = 3;
        return null;
      }

      const newIdx = verification.idx;   // T2478: the image the key check found (same index space as listImages)
      console.log(`\nAuto-downloading image [${newIdx}] (verified: from this prompt)...`);
      const dest = await downloadImage(page, type, newIdx);

      // Auto-resize to 1080x1920 (IG Story standard)
      if (dest && type !== 'raw') {
        resizeToIG(dest);
      }

      // T8: QA gate (checks exact 1080x1920 + size) · T5169 bob B: financialcrew raw = size only (not resized above)
      if (dest) {
        const qa = qaGate(dest, { dims: qaChecksDims(type, BRAND_FLAG) });
        if (!qa.pass) {
          console.error(`QA FAIL: ${qa.reason}`);
          heartbeat(taskId || '#13', 90, `QA-fail: ${qa.reason}`);
        } else {
          console.log(`QA PASS: ${qa.sizeKB}KB, ${qa.dimensions || 'dims OK'}`);
        }
      }

      heartbeat(taskId || '#13', 100, 'done');
      return dest;
    }

    // T2: Refusal — reframe and retry once
    if (result.refused && attempt < cfg.max_retries) {
      console.log('Reframing prompt for retry...');
      prompt = `Please create a professional visual: ${brief}. Style: clean, modern, vertical 9:16. Brand: iAgencyAIA. Generate now.`;
      continue;
    }

    // T1: Stall — page.reload and retry
    if (result.stalled && attempt < cfg.max_retries) {
      console.log('Refreshing page for retry...');
      try {
        await page.reload({ waitUntil: 'domcontentloaded', timeout: 30000 });
        await sleep(3000);
      } catch (e) {
        console.error('Reload failed:', e.message);
      }
      continue;
    }

    // Timeout or final failure
    if (result.refused) {
      console.error('REFUSED after retry:', result.reason);
      process.exitCode = 2;
      return null;
    }
  }

  console.error('FAILED after all retries');
  process.exitCode = 1;
  return null;
}

async function status(page) {
  const info = await page.evaluate((sel) => {
    const imgs = document.querySelectorAll(sel);
    const title = document.title;
    const url = window.location.href;
    return { title, url, imageCount: imgs.length };
  }, POSTER_IMG_SELECTOR);
  const max = cfg.max_chat_images || 40;
  const pct = Math.round((info.imageCount / max) * 100);
  console.log(`Tab: ${info.title}`);
  console.log(`URL: ${info.url}`);
  console.log(`DALL-E images: ${info.imageCount}/${max} (${pct}%)${info.imageCount >= max ? ' ⚠️ ROTATE NEEDED' : ''}`);
}

// T2775: set a brand chat's ChatGPT title from brands.<slug>.title. API only, in whatever ChatGPT tab is open: no
// navigation, no message sent. Success = the title read back from the server equals the config title.
async function renameChat(page, slug) {
  const b = cfg.brands && cfg.brands[slug];
  if (!b || !b.chat_id) throw new Error(`rename: brand "${slug}" has no chat_id in config`);
  const want = typeof b.title === 'string' ? b.title.trim() : '';
  if (!want) throw new Error(`rename: brands.${slug}.title is empty — set the title in poster.config.json first`);
  const r = await page.evaluate(async ([id, title]) => {
    try {
      const s = await (await fetch('/api/auth/session')).json();
      if (!s || !s.accessToken) return { error: 'no ChatGPT session in this tab (logged out?)' };
      const H = { Authorization: 'Bearer ' + s.accessToken, 'Content-Type': 'application/json' };
      const get = async () => { const g = await fetch('/backend-api/conversation/' + id, { headers: H }); return { status: g.status, j: g.ok ? await g.json() : null }; };
      const before = await get();
      if (!before.j) return { error: `chat ${id} not readable (HTTP ${before.status})` };
      if (before.j.is_temporary_chat) return { error: `chat ${id} is a temporary chat` };
      if (before.j.title === title) return { before: before.j.title, after: before.j.title, patch: null };
      const pr = await fetch('/backend-api/conversation/' + id, { method: 'PATCH', headers: H, body: JSON.stringify({ title }) });
      await new Promise((ok) => setTimeout(ok, 1500));
      const after = await get();
      return { before: before.j.title, after: after.j && after.j.title, patch: pr.status };
    } catch (e) { return { error: e.message }; }
  }, [b.chat_id, want]);
  if (r.error) throw new Error(`rename: ${r.error}`);
  const ok = r.after === want;
  console.log(JSON.stringify({ brand: slug, chat_id: b.chat_id, before: r.before, after: r.after, patch: r.patch, ok }));
  if (!ok) throw new Error(`rename: title read back "${r.after}" ≠ config "${want}" (PATCH ${r.patch})`);
}

// T3830 (designer 9 Nov; 3rd time after ijourney ebf878b + dreambank-carousel 3f2b63c): new-chat MERGES into the brand
// entry (a dropped base_brand = T599 ABORT on every send) and keeps the replaced id as previous_chat_id.
function brandEntryAfterNewChat(existing, chatId, createdIso) {
  if (!existing) return { chat_id: chatId, created: createdIso };
  return { ...existing, chat_id: chatId, created: createdIso, previous_chat_id: existing.chat_id };
}
// T3830: a brand with a "project" starts its chat on that Project's page (poster.config.json projects.<name> = "g-p-<hex>"),
// so the chat lives with the series chats. A project with no configured id is refused, never silently created outside it.
function newChatStartUrl(entry, projects) {
  if (!entry || !entry.project) return 'https://chatgpt.com/';
  const gid = (projects || {})[entry.project];
  if (!gid) throw new Error(`brand names project "${entry.project}" but poster.config.json has no projects.${entry.project} id (fix: add "projects": {"${entry.project}": "g-p-…"} from a series chat's gizmo_id)`);
  if (!/^g-p-[a-f0-9]{16,64}$/.test(gid)) throw new Error(`projects.${entry.project} must look like g-p-<hex>, got ${String(gid).slice(0, 40)}`);
  return `https://chatgpt.com/g/${gid}/project`;
}

// T5346 (designer T5331: "The Millionaire's Club" chat id): find-chat --title <text>, a READ-ONLY search of the account's chat
// list by title. Server list (/backend-api/conversations, newest first, up to FIND_CHAT_MAX chats), nothing navigated or changed.
// Prints only the matches: the rest of แบงค์'s chat titles never reach the output.
const FIND_CHAT_MAX = 1000;
// security dceca0b4 MUST: a short term matches nearly every title, so it would list most of แบงค์'s chats
const FIND_CHAT_MIN_TERM = 3, FIND_CHAT_MAX_HITS = 20;
const normTitle = (s) => String(s || '').normalize('NFC').replace(/[‘’]/g, "'").replace(/\s+/g, ' ').trim().toLowerCase();
function matchChats(items, q) {
  const n = normTitle(q);
  if (!n) return [];
  return items.filter(c => c && c.id && normTitle(c.title).includes(n)).map(c => ({ id: c.id, title: c.title, updated: c.update_time || '' }));
}
async function listChats(page, max = FIND_CHAT_MAX) {
  return page.evaluate(async (max) => {
    const s = await (await fetch('/api/auth/session')).json();
    if (!s || !s.accessToken) return { error: 'no session token (logged out?)' };
    const H = { Authorization: `Bearer ${s.accessToken}` }, out = [];
    let total = null;
    while (out.length < max) {
      const r = await fetch(`/backend-api/conversations?offset=${out.length}&limit=100&order=updated`, { headers: H });
      if (!r.ok) return { error: `HTTP ${r.status} at offset ${out.length}`, items: out, total };
      const d = await r.json(), its = Array.isArray(d.items) ? d.items : [];
      if (typeof d.total === 'number') total = d.total;
      for (const c of its) out.push({ id: c.id, title: c.title, update_time: c.update_time });
      if (!its.length || (total !== null && out.length >= total)) break;
    }
    return { items: out, total };
  }, max);
}
async function findChat(page, q) {
  const r = await listChats(page);
  if (r.error) throw new Error(`find-chat: ${r.error} (nothing changed) · fix: check the ChatGPT login in the slot ${SLOT} window`);
  const scope = `${r.items.length} chats read${r.total !== null && r.total > r.items.length ? ` of ${r.total} (newest first, cap ${FIND_CHAT_MAX})` : ''}`;
  const out = formatMatches(matchChats(r.items, q), q, scope, cfg.chatgpt_url);
  for (const l of out.lines) console.log(l);
  return out.code;
}
/** pure: what find-chat prints. > FIND_CHAT_MAX_HITS matches = the count only, no titles (exit 2: narrow the term) */
function formatMatches(hits, q, scope, base = 'https://chatgpt.com') {
  if (!hits.length) return { code: 1, lines: [`no chat title contains "${q}" · ${scope} (the account's chat list; chats inside a Project were not checked to be in it)`] };
  if (hits.length > FIND_CHAT_MAX_HITS) return { code: 2, lines: [`${hits.length} chats match "${q}" (more than ${FIND_CHAT_MAX_HITS}): no titles printed, use a longer --title · ${scope}`] };
  return { code: 0, lines: [...hits.map(h => `${h.id}  ${String(h.updated).slice(0, 10)}  ${h.title}  ${base}/c/${h.id}`), `${hits.length} match(es) · ${scope}`] };
}

async function newChat(page, rawBrandName) {
  const brandName = rawBrandName.toLowerCase();
  console.log(`[new-chat] Creating new ChatGPT chat for brand: ${brandName}`);

  // T2406 (แบงค์ '1 tab'): reuse the connected ChatGPT tab (same-tab navigation). T3014: that tab is the slot tab, and
  // the old new-tab path (POSTER_ONE_TAB=0) is gone: Chrome could open a 2nd tab in แบงค์'s window.
  if (process.env.POSTER_ONE_TAB === '0') console.log('[new-chat] POSTER_ONE_TAB=0 ignored (T3014): the slot tab is reused');
  const newPage = page;
  const dropPage = async () => {};   // never close the slot tab

  // Navigate to chatgpt.com home (fresh chat state), or the brand's Project page (T3830)
  const priorEntry = (cfg.brands || {})[brandName];
  let startUrl;
  try { startUrl = newChatStartUrl(priorEntry, cfg.projects); } catch (e) { console.error(`[new-chat] FAILED: ${e.message}`); process.exitCode = 1; return; }
  const wantProject = startUrl === 'https://chatgpt.com/' ? null : cfg.projects[priorEntry.project];
  if (wantProject) console.log(`[new-chat] brand is in Project "${priorEntry.project}" → starting at ${startUrl}`);
  await newPage.goto(startUrl, { waitUntil: 'domcontentloaded', timeout: 30000 }); await sleep(3000);
  await sleep(3000);

  // Verify we're on a clean home page, not redirected to an existing chat
  let url = newPage.url();
  const existingChatIds = Object.values(cfg.brands || {}).map(b => b.chat_id).filter(Boolean);

  if (existingChatIds.some(id => url.includes(id))) {
    console.log('[new-chat] Redirected to existing chat — forcing new via sidebar button...');
    try {
      await newPage.evaluate(() => {
        const links = Array.from(document.querySelectorAll('a'));
        const newBtn = links.find(a => a.href && a.href.endsWith('/') && a.textContent?.includes('New'));
        if (newBtn) { newBtn.click(); return; }
        const btn = document.querySelector('[data-testid="create-new-chat-button"]');
        if (btn) { btn.click(); return; }
        window.location.href = 'https://chatgpt.com/';
      });
      await sleep(3000);
    } catch {}
  }

  // Send seed message to create the chat
  const seed = `You are a brand poster designer for ${brandName}. Respond only: "Ready for ${brandName} posters."`;
  console.log('[new-chat] Sending seed message...');

  // T2397: shared visible-composer send; the chat URL changing to /c/<id> counts as the new turn here.
  if (!(await sendAndConfirm(newPage, seed, { label: 'new-chat', timeoutMs: 45000 }))) {
    console.error('[new-chat] FAILED: seed did not land (see line above)');
    await dropPage();
    process.exitCode = 1;
    return;
  }

  // Wait for URL to change to /c/<id>
  console.log('[new-chat] Waiting for chat ID in URL...');
  let chatId = null;
  for (let i = 0; i < 45; i++) {
    await sleep(1000);
    url = newPage.url();
    const match = url.match(/\/c\/([a-f0-9-]+)/);
    if (match && !existingChatIds.includes(match[1])) {
      chatId = match[1];
      break;
    }
  }

  if (!chatId) {
    // Last resort: check if URL has a chat ID even if it matches existing (could be coincidence)
    const match = newPage.url().match(/\/c\/([a-f0-9-]+)/);
    if (match && !existingChatIds.includes(match[1])) chatId = match[1];
  }

  if (!chatId) {
    console.error('[new-chat] FAILED: Could not capture NEW chat ID from URL after 45s');
    console.error('[new-chat] Current URL:', newPage.url());
    console.error('[new-chat] Existing chat IDs:', existingChatIds.map(id => id.slice(0, 8)).join(', '));
    await dropPage();
    process.exitCode = 1;
    return;
  }

  console.log(`[new-chat] NEW Chat ID captured: ${chatId}`);

  // T2197 (bob): never write an unsaved id into poster.config. Confirm the server has the chat
  // with a finished assistant reply to the seed before saving; otherwise fail and keep the old id.
  let persisted = null;
  for (let i = 0; i < 30 && !(persisted && persisted.ok); i++) {
    await sleep(1000);
    persisted = await newPage.evaluate(async (id) => {
      try {
        const s = await (await fetch('/api/auth/session')).json();
        const r = await fetch('/backend-api/conversation/' + id, { headers: { Authorization: 'Bearer ' + s.accessToken } });
        if (!r.ok) return { ok: false, status: r.status };
        const j = await r.json();
        const done = Object.values(j.mapping || {}).some(n => n.message && n.message.author.role === 'assistant' && n.message.status === 'finished_successfully');
        return { ok: done, status: r.status, temporary: !!j.is_temporary_chat, gizmo_id: j.gizmo_id || null };
      } catch (e) { return { ok: false, status: 'error: ' + e.message }; }
    }, chatId);
  }
  if (!persisted || !persisted.ok || persisted.temporary) {
    console.error(`[new-chat] FAILED: chat ${chatId} not confirmed saved on the server (${JSON.stringify(persisted)}) — poster.config.json NOT changed`);
    process.exitCode = 1;
    return;
  }
  console.log(`[new-chat] server confirms chat saved (HTTP ${persisted.status}, seed reply finished)`);
  if (wantProject && persisted.gizmo_id !== wantProject) {   // T3830: never save a series chat that landed outside its Project
    console.error(`[new-chat] FAILED: chat ${chatId} is in ${persisted.gizmo_id || 'no project'}, not ${priorEntry.project} (${wantProject}) — poster.config.json NOT changed`);
    process.exitCode = 1;
    return;
  }

  // Save to config
  // T3014: write the FILE's own content + this brand, never the merged cfg (that re-persisted code defaults, see 138af77,
  // and would persist an env override such as POSTER_CDP_URL). T3830: the brand entry is merged, not replaced.
  const onDisk = fs.existsSync(CONFIG_PATH) ? JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf-8')) : {};
  const merged = brandEntryAfterNewChat((onDisk.brands || {})[brandName], chatId, new Date().toISOString());
  if (!cfg.brands) cfg.brands = {};
  cfg.brands[brandName] = merged;
  onDisk.brands = { ...(onDisk.brands || {}), [brandName]: merged };
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(onDisk, null, 2), 'utf-8');
  console.log(`[new-chat] Saved to poster.config.json: brands.${brandName}.chat_id = ${chatId}`);
  console.log(`\n✅ Brand "${brandName}" ready. Use: node poster.js generate <type> <brief> --brand ${brandName}`);

  // The tab is closed by cleanupCreatedPages() on exit; connect() opens the chat by id next run (T2197).
  console.log(`[new-chat] Chat saved server-side at: ${newPage.url()} (slot tab, stays open)`);
}

function stripFlags(argv) {
  const out = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith('--project=') || argv[i].startsWith('--title=')) continue;   // T4249: read by poster-projects parseArgs
    if (argv[i] === '--brand' || argv[i] === '--force' || argv[i] === '--dry-run' || argv[i] === '--project' || argv[i] === '--title') {
      if (argv[i] !== '--force' && argv[i] !== '--dry-run') i++; // skip the value too
      continue;
    }
    out.push(argv[i]);
  }
  return out;
}

/**
 * T3680 (designer 4 Nov): the session gate's verdict. 'no-tab' = Admin-Oracle chatgpt-session-ensure.sh found no ChatGPT
 * tab at all (it fails "no ChatGPT tab open in CDP"): the shared slot L4 had been moved (aia's agent portal), not a dead
 * session, and poster's own connect() opens the brand chat in its slot. Every other failure keeps stopping the run.
 */
function sessionGateVerdict(code, output) {
  if (code === 0) return 'ok';
  if (code === 3) return 'busy';
  if (/no ChatGPT tab open in CDP/.test(output || '')) return 'no-tab';
  if (code === 2) return 'cdp';
  return 'dead';
}

async function main() {
  const [,, cmd, ...args] = stripFlags(process.argv);

  if (!cmd || cmd === 'help') {
    console.log(`Poster CLI v3.2 — ChatGPT DALL-E poster generation via CDP

Commands:
  resolve --brand <name>   Show resolved chat_id for brand (acceptance test)
  status              Check ChatGPT tab status + image count
  generate <type> <brief>  Generate poster (--brand required)
  new-chat --brand <name>  Create new ChatGPT chat for brand + save chat_id
  new-chat --project <name|g-p-id> --title <t>  Open a titled chat INSIDE a Project (starts with its sources +
                      instructions), print its URL; poster.config.json is not changed
  project-files list|add|remove --project <name|g-p-id> [files…]  Project Sources: list = name + size ·
                      add uploads through the Sources UI (≤10 per batch; every file pre-checked, one bad = nothing sent:
                      past 40 (Pro) or a name already there; a failure mid-run is reported by name, files already done
                      stay) · remove by file name · each change read back from the server
                      ⚠️ sources upload to OpenAI and stay there: brand, style or reference material only, NO customer
                      data, NO ψ/ files · source gate: every file real (no symlink), not under ψ/, pushed + unchanged ·
                      md/txt · PDF + pushed text twin X.pdf.txt (pdftotext -layout, ≥100 chars on every page)
                      or X.pdf.url (https) · images only from a *-project-sources/ folder · other types refused
                      (export to md)
  project-instructions get|set --project <name|g-p-id> [file]  get = print (or write to file) · set = Project
                      settings → Save, read back byte-equal
  find-chat --title <text>  READ-ONLY: chats whose title contains <text> (≥3 characters, case-insensitive, newest
                      first, ≤1000 chats): id · date · title · URL; prints only the matches · exit 1 = none ·
                      more than 20 = the count only, no titles (exit 2)
  create-project --name <name> [--instructions-file <md>]  Create a ChatGPT Project (sidebar → New project), print
                      its g-p id, save projects.<name>; a name that already exists once = its id, nothing created
                      (2+ = refused) · --instructions-file = Project settings → Save, read back byte-equal
  move-chat --brand <brand> --project <name>  Move the brand's chat into a Project from projects (chat menu →
                      Move to project), read back from the server (chat's project + the project's chat list), save
                      brands.<brand>.project · a generation running in it = TAB BUSY 75 · already there = no-op
  rename --brand <name>    Set that chat's ChatGPT title to brands.<name>.title (API only, no navigation)
  prompt <text>       Send raw prompt to ChatGPT (--brand required)
  wait [taskId]       Wait for current generation (with heartbeat)
  download [prefix] [index]  Download image by index (default: latest)
  download-all [prefix]      Download ALL images in conversation
  images              List all DALL-E images with index numbers
  roll-brand          Force rotate to fresh brand chat
  attach <img>... [msg]  Upload image(s) into the composer; with msg = send together (read-back checks the turn)
  attach --clear         Remove every staged attachment from the composer, read back 0 (T5322)
  reply [--wait]      Print the last ChatGPT reply TEXT (no images); --wait = until it stops writing
  log <out.md>        Save the whole conversation (user/assistant text + image ids) to a file

Types: atw · mb (MARKET) · holdings · insights · breaking · viral · motivation · aia · education · promo (navy) · fund (= holdings) · raw (custom prompt)

Flags:
  --brand <name>      Target specific brand (multi-brand config)
  --dry-run           Show chat ID + image count without sending
  --force             Override >20 image warning (hard-block cannot be overridden)

Safeguards:
  🚫 HARD BLOCK: --brand is REQUIRED for generate/prompt — no silent fallback
  ⚠️  WARNING: gen warns if chat has >20 images (requires --force)
  📝 LOGGING: every gen logs chat_id + prompt_hash to feed.log

Pipeline: T6 rotate (≥${cfg.max_chat_images} imgs) → generate → T9 verify (DOM adjacency)
          → download (3 fallbacks) → T8 QA gate (size check) → done
Recovery: T1 stall (${cfg.stall_threshold_polls} flat → reload, stable baseline) | T2 refusal → reframe
Exit codes: 0=ok, 1=project command refused / not proven, 2=refused, 3=T9 wrong-image, 4=blocked/warning, 75=TAB BUSY
Project name → id fails closed on 0 or 2+ matches (pass the g-p id then)
Config: ${CONFIG_PATH}

Examples:
  node poster.js generate atw "China sanctions + Thai FDI +73%"
  node poster.js generate atw "brief" --dry-run
  node poster.js status`);
    return;
  }

  // resolve command does not need a browser
  if (cmd === 'resolve') {
    if (!BRAND_FLAG) {
      console.error('🚫 ERROR: --brand is required.');
      console.error('   Available brands: ' + Object.keys(cfg.brands || {}).join(', '));
      process.exitCode = 1;
      return;
    }
    const resolved = resolveBrand(BRAND_FLAG);
    if (!resolved) {
      console.error(`🚫 Brand "${BRAND_FLAG}" not found.`);
      console.error('   Available brands: ' + Object.keys(cfg.brands || {}).join(', '));
      process.exitCode = 1;
      return;
    }
    console.log(`brand: ${resolved.slug}`);
    console.log(`chat_id: ${resolved.chat_id}`);
    return;
  }

  // T5346: find-chat needs its --title before any browser work
  let findTitle = null;
  if (cmd === 'find-chat') {
    const i = process.argv.indexOf('--title');
    findTitle = i >= 0 ? process.argv[i + 1] : null;
    if (!findTitle || normTitle(findTitle).length < FIND_CHAT_MIN_TERM) { console.error(`Usage: poster.js find-chat --title "<part of the chat title, ≥${FIND_CHAT_MIN_TERM} characters>"   (read-only)`); process.exitCode = 1; return; }
  }

  // T4249: project commands parse their own flags from the raw argv (and refuse a bad one before any browser work)
  // T4279: so this runs BEFORE the T1097 session gate (that gate spawns a CDP check: a typo'd brand got a session error)
  const PROJECT_CMDS = new Set(['project-files', 'project-instructions', 'create-project', 'move-chat']);
  let projArgs = null;
  if (PROJECT_CMDS.has(cmd) || (cmd === 'new-chat' && process.argv.some((x) => x === '--project' || x.startsWith('--project=')))) {
    try { projArgs = projects.parseArgs(process.argv.slice(2)); } catch (e) { console.error(`🚫 ${e.message}`); process.exitCode = 1; return; }
    if (cmd === 'new-chat' && BRAND_FLAG) { console.error('🚫 new-chat takes --brand OR --project, not both'); process.exitCode = 1; return; }
    // T4279: config-level refusals (unknown brand / project, bad --name / --instructions-file) before the browser is touched
    const pre = projects.precheck(cmd, projArgs, BRAND_FLAG, CONFIG_PATH);
    if (pre) { console.error(`🚫 ${pre}`); process.exitCode = 1; return; }
  }

  // T1097 step-0: verify ChatGPT session is alive before connecting
  const ensureScript = path.join(process.env.HOME || '/home/curfew',
    'repos/github.com/BankCurfew/Admin-Oracle/scripts/chatgpt-session-ensure.sh');
  if (fs.existsSync(ensureScript)) {
    // T3680: capture the gate's output (echoed as before) so its one non-session verdict can be told apart
    const g = require('child_process').spawnSync('bash', [ensureScript], { encoding: 'utf8', timeout: 30000 });
    const gOut = `${g.stdout || ''}${g.stderr || ''}`;
    if (gOut) process.stdout.write(gOut);
    const verdict = sessionGateVerdict(g.status === null ? 1 : g.status, gOut);
    if (verdict === 'no-tab') {
      // no ChatGPT tab anywhere (e.g. aia's run left the shared slot on the agent portal): not a dead session. connect()
      // opens the brand chat in poster's own slot and stops with CONNECT FAILED if the login is really gone.
      console.log(`[gate] no ChatGPT tab open: continuing, the brand chat opens in slot ${SLOT} (T3680)`);
    } else if (verdict !== 'ok') {
      const code = g.status || 1;
      if (code === 3) {
        // T2753: exit 3 = TAB BUSY (the tab's page thread did not answer; cookies were not the problem) — never re-login
        console.error(`⏳ TAB BUSY (session gate exit 3): the ChatGPT tab is busy, the session is fine. Retry in a minute.`);
      } else if (code === 2) {
        console.error(`🚫 T1097 SESSION GATE (exit 2): CDP :9222 unreadable — cannot check the session. Check Chrome/CDP, then retry.`);
      } else {
        console.error(`🚫 T1097 SESSION GATE FAILED (exit ${code}): ChatGPT session not healthy.`);
        console.error('   Fix: re-login to ChatGPT in แบงค์\'s Chrome, then retry.');
      }
      process.exitCode = code;
      return;
    }
  }

  // T2406: new-chat creates the brand, so it cannot resolve the brand's chat first (connect() exits for an unknown brand).
  // It attaches to the one existing ChatGPT tab instead; newChat() navigates that tab to a fresh chat.
  // T2775: rename is API-only, so it also runs in whatever ChatGPT tab is open (never navigates it)
  // T2801: a render stalls Chrome's CDP attach, so wait for it BEFORE connecting (every command, said out loud), and a
  // connect that still gets no answer ends as TAB BUSY (exit 75) instead of hanging with no output
  let browser, page;
  try {
    await waitRenderIdle('connect');
    ({ browser, page } = (cmd === 'new-chat' || cmd === 'rename' || cmd === 'find-chat' || projArgs) ? await connectAnyChatgptTab() : await connect());
  } catch (e) {
    if (e instanceof TabBusyError) { console.error('⏳', e.message); process.exit(EXIT_TAB_BUSY); }
    throw e;
  }

  try {
    switch (cmd) {
      case 'status': case 'st':
        await status(page);
        break;
      case 'generate': case 'gen':
        await generate(page, args[0] || 'raw', args.slice(1).join(' '), args[0]);
        break;
      case 'prompt': case 'send': {
        process.exitCode = await promptCmd(page, args.join(' '), BRAND_FLAG);
        break;
      }
      case 'wait': {
        // T1781: waitForImage() itself only reaches 95% (image-detected) — the 100%
        // done HB otherwise only fires inside generate()'s post-verify/QA pipeline
        // (line ~947), which this standalone wait path never runs. Without this,
        // every prompt+wait custom-prompt gen orphans HB stream #13 at 95% by
        // construction, and hb-checker eventually pages it as false STUCK. Fire the
        // same 100% done stamp generate() uses on success; failure paths already
        // emit their own loud HB from inside waitForImage() (refused/stalled/timeout).
        const waitResult = await waitForImage(page, args[0] || '#13');
        if (waitResult.ok) {
          heartbeat(args[0] || '#13', 100, 'done');
        }
        break;
      }
      case 'download': case 'dl':
        await downloadImage(page, args[0], args[1]);
        break;
      case 'download-all': case 'dl-all':
        await downloadAll(page, args[0]);
        break;
      case 'images': case 'imgs': {
        const dalleImgs = await listImages(page);
        console.log(`${dalleImgs.length} DALL-E images:`);
        dalleImgs.forEach((img, i) => console.log(`  [${i}] ${img.w}x${img.h} ${img.alt || img.src}`));
        break;
      }
      case 'attach':
        await attachCmd(page, [...args]);
        break;
      case 'reply':
        await replyCmd(page, process.argv.slice(3));
        break;
      case 'log':
        await logCmd(page, args[0]);
        break;
      case 'roll-brand': case 'rotate':
        await rollBrandChat(page);
        break;
      case 'rename':
        await renameChat(page, BRAND_FLAG);
        break;
      case 'project-files':
        process.exitCode = await projects.projectFilesCmd(page, projArgs, { browserPath, dryRun: DRY_RUN });
        break;
      case 'project-instructions':
        process.exitCode = await projects.projectInstructionsCmd(page, projArgs, { dryRun: DRY_RUN });
        break;
      case 'create-project':
        process.exitCode = await projects.createProjectCmd(page, projArgs, { configPath: CONFIG_PATH, dryRun: DRY_RUN });
        break;
      case 'move-chat':
        process.exitCode = await projects.moveChatCmd(page, projArgs, { brand: BRAND_FLAG, configPath: CONFIG_PATH, dryRun: DRY_RUN });
        break;
      case 'find-chat':
        process.exitCode = await findChat(page, findTitle);
        break;
      case 'new-chat': {
        if (projArgs) { process.exitCode = await projects.newProjectChat(page, projArgs, { sendAndConfirm }); break; }
        const brandName = BRAND_FLAG || args[0];
        if (!brandName) {
          console.error('Usage: poster.js new-chat --brand <name>');
          process.exitCode = 1;
          break;
        }
        await newChat(page, brandName);
        break;
      }
      default:
        console.error(`Unknown command: ${cmd}. Run with 'help'.`);
    }
  } finally {
    await cleanupCreatedPages();
    if (_releaseSlot) await _releaseSlot(); else browser.disconnect();   // T3014: release = close stray tabs IN the slot, drop the lock, disconnect
  }
}

// Signal handler: close created tabs even on kill
process.on('SIGINT', async () => { await cleanupCreatedPages(); process.exit(130); });
process.on('SIGTERM', async () => { await cleanupCreatedPages(); process.exit(143); });

if (require.main === module) main()
  .then(() => process.exit(process.exitCode || 0))
  .catch(async e => {
    // T2753: a busy tab is its own exit so a caller can retry instead of reading it as a broken session.
    // 75 = EX_TEMPFAIL ("try again later"); 4 is taken by the T599 cross-brand ABORT (bob 7 Oct, designer caught it).
    if (e instanceof TabBusyError) { console.error('⏳', e.message); await cleanupCreatedPages(); process.exit(EXIT_TAB_BUSY); }
    console.error('ERROR:', e.message); process.exit(1);
  });   // T2790: requirable by test/t2790-stalled-send.test.js
module.exports = { matchChats, formatMatches, clearAttachments, composerFileInput, logToFeed, assertBrandMatch, sendAndConfirm, promptCmd, installComposerFinder, liveRenders, attachFiles, heartbeat, serverLanded, sessionGateVerdict, brandEntryAfterNewChat, newChatStartUrl, browserPath, qaGate, qaChecksDims, resizeToIG, listImagesSettled };   // T4307: listImagesSettled for test/t4307-wait-for-images   // T3014: attachFiles for test/t3014-attach-wait
