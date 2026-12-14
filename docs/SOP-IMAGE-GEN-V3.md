# SOP: Image Generation v3.3 — Unified Pipeline

> **Version**: 3.3 | **Date**: 2026-11-15  
> **Owner**: DocCon-Oracle (canonical) · BotDev-Oracle (implementation)  
> **Ref**: gemini-proxy-tools#13, BoB-Oracle#158  
> **Status**: ACTIVE — supersedes all prior image-gen SOPs  
> **Enforced by**: DocCon + QA

---

## Decision Matrix — Which Tool When

> **14 Oct 2026 (แบงค์, T3030): Gemini is dropped. AI image gen = `poster.js` / skill `/poster` (CDP → ChatGPT DALL-E) ONLY.**
> `gemini-gen.sh` and `chatgpt-gen.sh` are **not** fallbacks: both ride the MQTT browser-proxy extension, which stalls every command
> (`chrome.storage.local.set` hangs, claude-browser-proxy `background.js:165`). The struck-through cells below are history.

| Use Case | PRIMARY | FALLBACK | Notes |
|----------|---------|----------|-------|
| **Brand posters** (iAgencyAIA marketing, social media) | `poster.js` (CDP/ChatGPT DALL-E) | none · ~~MQTT gemini-gen.sh~~ | poster.js has brand template, logo memory, 9:16 format |
| **News hero images** (daily news, concepts) | HTML template + Chrome headless | `poster.js` · ~~Gemini via gemini-gen.sh~~ | Real photos preferred for real events per Designer conduct |
| **General AI images** (one-off, non-branded) | `poster.js` / `/poster` · ~~`gemini-gen.sh` (MQTT)~~ | OpenAI API (Tier 3, แบงค์ approval) | For quick gen without brand requirements |
| **Bulk/automated** (scheduled, pipeline) | API (gpt-image-1/Gemini) | poster.js CDP | Tier 3 — requires แบงค์ API key approval |

---

## Pipeline 1: CDP poster.js (PRIMARY for brand posters)

**What**: Puppeteer connects to Chrome via CDP (localhost:9222), controls ChatGPT brand chat directly.

**Advantages over MQTT**:
- Brand context preserved (logo, colors, style in chat history)
- No extension dependency (works even if Gemini extension is offline)
- Faster iteration (no MQTT pub/sub overhead)
- Structured error handling possible (refusal detection)

### Flow

```
1. Connect CDP → Chrome (localhost:9222)
2. Take its own slot window (`~/.oracle/tools/cdp-window.mjs` slot L4, pinned; `POSTER_SLOT` to change; T3014 bob DECISION A) and open the brand chat (BRAND_CHAT_ID) in it. Never attaches or opens tabs in แบงค์'s window; released at exit
   - T3014: everything (incl. `new-chat`) runs in that ONE slot tab. `POSTER_ONE_TAB=0` (old new-tab path) is **ignored** with a log line: a 2nd tab could open in แบงค์'s window. Sends and attach wait up to 45 s (`POSTER_COMPOSER_WAIT_MS`) for ChatGPT's late-mounting composer
   - T5321/T5322: attach uploads into the **visible** composer (a brand chat can render 2 forms, the first hidden). `attach <img>` with no message leaves the file **staged**, and the draft is shared by every tab of the profile: the next `prompt` in that chat sends it. Unstage with `poster.js attach --clear --brand <b>` (removes every chip, reads back 0; exit 1 if any is left or no composer is visible)
     - `--clear` removes **every** staged file in that brand chat, including one staged by hand from another tab (the draft is shared): brand chats belong to poster, don't stage files there by hand (security LOW, c1b69d0b)
3. Compose prompt from BRAND_TEMPLATE + input
4. Send → poll for generation complete
5. Detect: success / refusal / stall
6. On success → download image → QA gate
7. On refusal → reframe neutral + retry once
8. On stall (2 timeouts) → page.reload → retry
9. Save to OUTPUT_DIR → deliver
```

### Usage

```bash
# /poster skill (RECOMMENDED — wraps full pipeline with recovery + QA)
/poster promo "ประกันชีวิต CI ครอบคลุม 50 โรค"
/poster story "ข่าวดี ลูกค้า AIA ต่ออายุได้"

# Direct node (when skill unavailable)
node scripts/poster.js generate "ประกันชีวิต CI" --type promo --badge "สาระประกัน"
```

### ChatGPT Projects (T4249, `project-files` / `project-instructions` / `new-chat --project`)

- **What may go in**: project sources upload to OpenAI and stay there. Brand, style or reference material only: **no customer data, no ψ/ files** (security C1 on gemini-proxy-tools#68).
- **Source gate** (`scripts/project-source-gate.js`, runs before any upload, one refused file = nothing uploaded). Every source (and its twin or .url) must be its own real file (no symlink anywhere in the path, nothing under `ψ/`), tracked, unchanged since its last commit, and pushed, because the pre-push secret/PII scan reads only pushed text and skips binaries:
  - **md / txt**: pushed.
  - **PDF**: pushed, plus ONE of: a **text twin** `X.pdf.txt` made with `pdftotext -layout X.pdf X.pdf.txt` and pushed with it (it must equal a fresh extraction and hold ≥ 100 non-space characters on **every** page, not on average; a page under that = an image-only page the scan can't read, refused) · or a **public source** `X.pdf.url` holding one https URL (e.g. the aia.co.th brochure page), pushed.
  - **Images** (png/jpg/jpeg/webp/gif): pushed, and only from a brand-asset folder named `project-sources` or `*-project-sources` (e.g. `Designer-Oracle/output/t4249/acep-project-sources/`).
  - **Anything else** (docx, xlsx, zip …): refused, export it to md.
- Runs in the poster's own L4 slot window, never แบงค์'s tabs. Name → project id fails closed on 0 or 2+ matches; every file is checked before the first upload (one bad file = nothing sent); a failure mid-run is reported by name and the files already done stay; each change is read back from the server.

### Find a chat id by title (T5346, `find-chat`)

- `node poster.js find-chat --title "<part of the title>"`: READ-ONLY. Reads the account's chat list (newest first, up to 1000) in the slot tab and prints only the matching chats (id · date · title · URL); exit 1 = no match. The term must be ≥3 characters, and more than 20 matches prints the count only, no titles (exit 2), so a short term cannot list แบงค์'s chats (security dceca0b4). Nothing is opened, renamed or sent. Chats inside a Project were not checked to be in that list.

### Create a project / move a brand chat in (T4279, `create-project` / `move-chat`)

- `node poster.js create-project --name "<name>" [--instructions-file <md>] [--dry-run]`: sidebar "Add new project" → name → Create. Idempotent by exact name (exists = nothing created); 2+ projects with that name = refused. Writes `projects.<name> = g-p-…` and prints the id. With `--instructions-file` it sets the instructions and reads them back.
- `node poster.js move-chat --brand <brand> --project "<name>" [--dry-run]`: chat title menu (header) → "Move to project" → the project. Done only when the server says the chat's project = that id **and** the project's chat list holds it; then writes `brands.<brand>.project`. Already there = nothing moved. A busy chat = exit 75 (retry later).
- **Instructions files go to OpenAI like a source** (security C1 on #73): `--instructions-file` and `project-instructions set` take only a `.md`/`.txt` that passes the source gate above (tracked, pushed, unchanged, no symlink, nothing under `ψ/`), checked before the browser.
- Both refuse before any browser work on an unknown brand/project or a missing `--name` (config md5 unchanged). They run in the slot window with a desktop-size viewport set on the tab only (the narrow slot window hides the sidebar); the window itself is never resized.

### Config (poster.config.json — after T4 de-hardcode)

```json
{
  "BRAND_CHAT_ID": "6a2e2fee-f228-83ec-a55a-e85f221d620f",
  "OUTPUT_DIR": "/mnt/c/Users/mbank/OneDrive/AIA/Posters",
  "DOWNLOADS_DIR": "/mnt/c/Users/mbank/Downloads",
  "CDP_PORT": 9222,
  "MAX_RETRIES": 2,
  "GENERATION_TIMEOUT_MS": 180000,
  "HEARTBEAT_INTERVAL_MS": 30000
}
```

---

## Pipeline 2: MQTT gemini-gen.sh (HISTORY: dropped 14 Oct 2026, T3030; do not use)

**What**: Chrome Extension + MQTT broker controls Gemini browser tab.

**When to use**:
- poster.js CDP connection fails (Chrome not running, port blocked)
- Non-branded image generation (general AI art, concepts)
- Gemini-specific features (e.g., Gemini handles certain styles better)

### Flow

```bash
GEN=~/repos/github.com/BankCurfew/gemini-proxy-tools/scripts/gemini-gen.sh

# Standard generation + download
$GEN "prompt" --download "filename-prefix"

# New chat (fresh context)
$GEN "prompt" --new --download "prefix"

# Pin specific tab
$GEN "prompt" --tab $TAB_ID --download "prefix"
```

### Prerequisites
- Mosquitto broker running (ports 1883 + 9001)
- Chrome extension loaded + green badge
- Gemini tab open

### Known Limitations
- Chrome may save as `unnamed (N).jpg` ignoring prefix
- Shadow DOM issues on older extension versions
- No refusal detection (stalls silently on blocked prompts)
- No auto-refresh recovery

---

## Pipeline 3: OpenAI gpt-image-1 API (Tier 3 — NOT YET APPROVED)

**Status**: Awaiting แบงค์ cost approval. Do NOT implement until approved.

**When approved, use for**:
- Bulk automated generation (daily news pipeline)
- Cases where 10-30s response time matters (vs 60-180s browser)
- Structured error handling needed

**Ref**: DocCon-Oracle/CLAUDE_openai_image_gen_conduct.md for prompt standards.

---

## Failure Recovery (T1 + T2 — BotDev implementing)

### Auto-Refresh Recovery (poster.js)
```
Generation attempt
  ├─ Success → proceed to download
  ├─ Timeout (180s) → retry count++
  │   ├─ retry < 2 → page.reload() → retry same prompt
  │   └─ retry >= 2 → FAIL → report the blocker (no MQTT fallback since 14 Oct 2026, T3030)
  └─ Flat response count (no change 2 polls) → same as timeout
```

### Refusal Detection (poster.js)
```
After send, poll last assistant message:
  ├─ Matches EN refusal: "I can't generate|unable to create|violates policy"
  ├─ Matches TH refusal: "ไม่สามารถสร้าง|ขัดต่อนโยบาย"
  ├─ OR: response count unchanged after 60s
  └─ Action: return {refused: true, reason: "..."} with distinct exit code
      → Caller reframes prompt neutral + retries ONCE
      → Second refusal → FAIL with reason logged
```

---

## Heartbeat (Rule #9 compliance)

Any generation taking >30s MUST emit heartbeat:

```bash
echo "$(date '+%Y-%m-%d %H:%M:%S') | Designer-Oracle | $(hostname) | Notification | Designer-Oracle | heartbeat » HB: #poster-gen 50% waiting for DALL-E response" >> ~/.oracle/feed.log
```

poster.js emits heartbeat every tick during the 180s wait loop automatically (after T5).
Every run that ends without an image (refused, timeout, last stall, failed send, T9 fail, Ctrl-C) closes its own stream at exit with `HB: <id> 100% done ended without image (exit N, last: <status>)` (T3264, gemini-proxy-tools#57), so no stream is left open for hb-checker. `wait T####` carries the ticket id as the stream id; `generate <type>` uses the poster type as its id.

---

## QA Gate (T8 — post-download verification)

Before delivering any brand poster:

| Check | Method | FAIL action |
|-------|--------|-------------|
| Aspect ratio 9:16 | `identify -format "%wx%h"` | Reject + regenerate |
| File size > 100KB | `stat --printf="%s"` | Reject (blank/corrupt) |
| Logo present (optional) | Vision check or manual | Flag for review |
| Thai text readable | Visual inspection | Flag for review |

---

## Superseded Documents

This SOP v3.0 **supersedes** the following. Do NOT follow them for poster generation:

| Document | Status | Action Needed |
|----------|--------|---------------|
| Designer-Oracle CLAUDE.md §"Image Generation — Gemini MQTT Proxy (Primary)" | ❌ STALE | Must be updated to reference this SOP |
| Raw MQTT examples in Designer CLAUDE.md lines 191-215 | ❌ STALE | Replace with poster.js reference |
| Any standalone "MQTT image gen SOP" | ❌ DELETED | This document is canonical |

**What remains valid**:
- ~~Global CLAUDE.md Rule #4 (gemini-gen.sh for general Gemini use) — still valid for NON-poster use~~ superseded 14 Oct 2026: GR#4 = `/poster` (DALL-E) only
- Designer CLAUDE_poster_conduct.md (layout/typography/QA rules) — still valid for design standards
- DocCon CLAUDE_openai_image_gen_conduct.md — still valid for OpenAI API when approved

---

## Change Log

| Version | Date | Author | Change |
|---------|------|--------|--------|
| 3.3 | 2026-11-15 | Dev (T4249, security F2) | Project source gate replaces the interim md/txt-only line: PDF via text twin or public .url, images from a *-project-sources folder, other binaries refused; no symlinks, nothing under ψ/ (security S1/S2) |
| 3.2 | 2026-11-15 | Dev (T4249, security C1) | ChatGPT Projects section: sources go to OpenAI, brand/style/reference only, no customer data or ψ/ files, md/txt sources from a pushed commit, no PDF/binary until the F2 source gate; add/remove wording = pre-check all-or-nothing, mid-run failures reported by name (DocCon F1-F3) |
| 3.1 | 2026-10-14 | Admin (bob T3030) | Gemini dropped (แบงค์): poster.js/`/poster` only; MQTT gemini-gen/chatgpt-gen marked history (extension stalls, background.js:165) |
| 3.0 | 2026-07-05 | DocCon | Unified SOP: CDP primary, MQTT fallback, recovery specs |
| 2.x | 2026-06 | Various | Multiple conflicting SOPs across repos |
| 1.0 | 2026-05 | Designer | Original MQTT-only approach |
