// dot-fake-cdp.mjs — T5030 TEST ONLY: stands in for ~/.oracle/tools/cdp-window.mjs (DOT_CDP_WINDOW) in dot-e2e.test.js.
// getWindow() launches a local headless Chromium (playwright cache) instead of attaching to แบงค์'s Chrome on :9222.
import { createRequire } from 'module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const require = createRequire(import.meta.url);
const puppeteer = require('puppeteer-core');
function chrome() {
  const base = path.join(os.homedir(), '.cache/ms-playwright');
  for (const d of fs.readdirSync(base).filter((x) => /^chromium-\d+$/.test(x)).sort().reverse()) {
    const p = path.join(base, d, 'chrome-linux64/chrome'); if (fs.existsSync(p)) return p;
  }
  throw new Error('no local chromium');
}
export async function getWindow() {
  const browser = await puppeteer.launch({ executablePath: chrome(), headless: true, args: ['--no-sandbox'] });
  const page = await browser.newPage();
  return { browser, page, pinned: true, release: async () => { await browser.close(); } };
}
