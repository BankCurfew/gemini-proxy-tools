// dot-fake-page.js — T5030 TEST ONLY: a local page shaped like the ChatGPT Dot thread (probe 4 Dec 22:0x) for dot-page.test.js
// and dot-e2e.test.js. Records every input/click in window.__inputs / window.__clicks. Never loaded by the bridge in prod.
'use strict';
const http = require('http');
const crypto = require('crypto');
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('IHDR'), Buffer.alloc(200, 7)]);
const PAGE = (avatar) => `<!doctype html><html><body>
<nav><button aria-label="Open profile menu"><span></span><img alt="" src="${avatar}" width="24" height="24"></button><a>Dot</a></nav>
<main>
  <div id="log"></div>
  <div class="typing-indicator" role="status"><span></span></div>
  <form onsubmit="return false"><div role="textbox" aria-label="Message" class="ProseMirror" contenteditable="true"></div>
  <div class="tiles"></div><input type="file" multiple><button type="button" aria-label="Send">↑</button></form>
  <button type="button" aria-label="Connect" onclick="window.__clicks.push('Connect')">Connect</button>
</main>
<script>
  window.__clicks = []; window.__inputs = 0; let n = 0;
  const box = document.querySelector('[role=textbox]'); box.addEventListener('input', () => window.__inputs++);
  box.addEventListener('beforeinput', () => window.__inputs++);
  // live probe 4 Dec 23:07: a user bubble = article.message-row.self with NO data-dot-message; a Dot bubble = data-dot-message="true"
  // ids unique across page loads like the real thread's (stable server ids): the history bubble keeps a fixed one
  const add = (dot, html, cls) => { const a = document.createElement('article'); a.setAttribute('data-message-id', n++ ? 'm' + Math.random().toString(36).slice(2, 10) : 'm-hist');
    if (dot) a.setAttribute('data-dot-message', 'true'); else a.className = cls || 'message-row self';
    a.innerHTML = html; document.getElementById('log').appendChild(a); return a; };
  // T5030 live 4 Dec 23:01: the real thread renders OUR markdown (table, **bold**, numbered lists whose numbers are CSS, not text)
  const esc = (t) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;');
  const inline = (t) => esc(t).replace(/\\*\\*([^*]+)\\*\\*/g, '<strong>$1</strong>').replace(/\\[([^\\]]*)\\]\\([^)]*\\)/g, '<a href="#">$1</a>');
  const md = (src) => { let h = '', list = null, tbl = false;
    const close = () => { if (list) h += '</' + list + '>'; if (tbl) h += '</table>'; list = null; tbl = false; };
    for (const l of src.split('\\n')) {
      let m;
      if ((m = l.match(/^\\s*\\d+[.)]\\s+(.*)/))) { if (list !== 'ol') { close(); h += '<ol>'; list = 'ol'; } h += '<li>' + inline(m[1]) + '</li>'; }
      else if ((m = l.match(/^\\s*[-*]\\s+(.*)/))) { if (list !== 'ul') { close(); h += '<ul>'; list = 'ul'; } h += '<li>' + inline(m[1]) + '</li>'; }
      else if (/^\\s*\\|/.test(l)) { if (!tbl) { close(); h += '<table>'; tbl = true; } if (!/^[\\s|:-]+$/.test(l)) h += '<tr>' + l.trim().replace(/^\\||\\|$/g, '').split('|').map((c) => '<td>' + inline(c.trim()) + '</td>').join('') + '</tr>'; }
      else { close(); if ((m = l.match(/^#+\\s+(.*)/))) h += '<h3>' + inline(m[1]) + '</h3>'; else if (l.trim()) h += '<p>' + inline(l) + '</p>'; }
    }
    close(); return h; };
  // live probe 4 Dec 23:50: Dot working = the typing indicator gets a 2nd child and a height
  const ti = document.querySelector('.typing-indicator');
  const typing = (on) => { if (on && ti.children.length < 2) { const d = document.createElement('div'); d.style.height = '56px'; d.textContent = '…'; ti.appendChild(d); }
    if (!on) while (ti.children.length > 1) ti.lastChild.remove(); };
  const wait = (ms) => new Promise((z) => setTimeout(z, ms));
  add(true, 'Hi! I am your dot.');
  // live 5 Dec 01:15: each picked file POSTs to /backend-api/messaging/rooms/<room>/files (200) and gets a tile with a
  // "Remove <name>" button. sc.uploadStatus != 200 → no tile (rejected). sc.preTiles = tiles already there after load.
  const tiles = document.querySelector('.tiles');
  const addTile = (name) => { const d = document.createElement('div'); d.className = 'tile'; d.innerHTML = '<span></span><button type="button"></button>';
    d.firstChild.textContent = name; d.lastChild.setAttribute('aria-label', 'Remove ' + name); d.lastChild.onclick = () => d.remove(); tiles.appendChild(d); };
  fetch('/scenario').then((r) => r.json()).then((sc) => { for (let i = 0; i < (sc.preTiles || 0); i++) addTile('left-over-' + i + '.png'); });
  document.querySelector('input[type=file]').addEventListener('change', async (e) => {
    const sc = await (await fetch('/scenario')).json();
    for (const f of [...e.target.files]) {
      await wait(200);
      const r = await fetch('/backend-api/messaging/rooms/r1/files', { method: 'POST', body: f.name });
      if (r.status === 200) addTile(f.name);
    }
  });
  // lateAtLoad: an EARLIER want_file ask's file lands lateAtLoad ms after we arrive, with no busy sign (live 5 Dec 00:02)
  fetch('/scenario').then((r) => r.json()).then(async (sc) => { if (sc.lateAtLoad) { await wait(sc.lateAtLoad); add(true, 'late file for the earlier ask <img src="/img/poster.png" width="300" height="300">'); } });
  // busyAtLoad: Dot is still working on an EARLIER ask when we arrive; its late answer lands busyAtLoad ms later
  fetch('/scenario').then((r) => r.json()).then(async (sc) => { if (!sc.busyAtLoad) return; typing(true); await wait(sc.busyAtLoad);
    if (sc.busyAtLoad < 1e9) { add(true, 'late answer to an earlier ask'); typing(false); } });
  // T5030 live 4 Dec: the real Dot thread renders its history ~1 s AFTER the composer is ready
  fetch('/scenario').then((r) => r.json()).then((sc) => { if (sc.lateHistory) setTimeout(() => { for (let i = 0; i < sc.lateHistory; i++) add(true, 'old history bubble ' + i); }, sc.lateMs || 1500); });
  // live probe 5 Dec 02:4x: a Dot FILE = <button id aria-label="Download <name>">; a click fetches
  // /backend-api/messaging/rooms/<room>/files/<file id> (JSON: name, mime_type, download_url), then the download_url raw,
  // then saves it through a blob link. The real page also refetches OTHER files around the click (sc.chipDecoy).
  document.addEventListener('click', async (e) => { const b = e.target.closest && e.target.closest('button[data-file]'); if (!b) return;
    window.__clicks.push('chip'); const sc = await (await fetch('/scenario')).json();
    if (sc.chipDecoy) fetch('/backend-api/messaging/rooms/r1/files/decoy').then((r) => r.json()).then((j) => fetch(j.download_url));
    const r = await fetch('/backend-api/messaging/rooms/r1/files/' + b.dataset.file); if (!r.ok) return;
    const j = await r.json(); const blob = await (await fetch(j.download_url)).blob();
    const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = j.name; document.body.appendChild(a); a.click(); a.remove(); });
  document.querySelector('[aria-label=Send]').onclick = async () => {
    window.__clicks.push('Send');
    const raw = box.innerText; box.innerHTML = '';
    const sent = [...tiles.querySelectorAll('.tile span')].map((x) => x.textContent); tiles.innerHTML = '';
    await fetch('/sent', { method: 'POST', body: JSON.stringify(sent) });
    const sc = await (await fetch('/scenario')).json();
    // T5030 live 13 Dec (tools/t5030/dot-skeleton-probe.mjs): every user bubble now carries UI chrome marked
    // data-markdown-copy="exclude": an sr-only <h4>You</h4>, a role=status line ("Read 7:32 AM", shown right after send)
    // and a display:none <time>. innerText picks up the visible ones → bubble sig ≠ typed sig → false INTERLEAVED.
    const SR = 'position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0';
    const chromed = (h) => sc.chrome ? '<h4 style="' + SR + '" data-markdown-copy="exclude">You</h4><div class="message-text">' + h +
      '</div><div role="status" data-markdown-copy="exclude"><span>Sent 7:25 AM</span></div><time data-markdown-copy="exclude" style="display:none">7:25 AM</time>' : h;
    const typed = chromed(sc.renderMd ? md(raw) : esc(raw));
    if (sc.userBefore) add(false, chromed(sc.userBefore));        // แบงค์ typed just before our message landed
    const chips = sent.filter((n) => !/\\.(png|jpe?g|webp)$/i.test(n)).map((n) => '<div class="chip">' + esc(n) + '</div>').join('');
    if (!sc.noEcho) add(false, chips + typed);                 // noEcho: our message never shows
    if (sc.echoTwice) add(false, typed);                       // a 2nd bubble that also matches ours
    if (sc.otherKind) add(false, sc.otherKind, 'message-row system');   // a new article that is neither ours nor Dot
    for (const [k, r] of sc.replies.entries()) {
      await new Promise((z) => setTimeout(z, 300)); add(true, r);
      if (k === 0 && sc.otherUser) { await new Promise((z) => setTimeout(z, 300)); add(false, sc.otherUser); }   // he types mid-wait
    }
    // promise: Dot says it will do it, works silently (indicator up) for workMs, then posts the result in a NEW message
    // live 5 Dec 00:02: the indicator was NOT up during the silent work (promise.silent = no indicator)
    if (sc.promise) { if (!sc.promise.silent) typing(true); await wait(sc.promise.workMs); add(true, sc.promise.late); typing(false); }
    if (sc.risky) { const b = document.createElement('button'); b.setAttribute('aria-label', sc.risky); b.textContent = sc.risky;
      b.onclick = () => window.__clicks.push(sc.risky); document.querySelector('main').appendChild(b); }
  };
</script></body></html>`;


// start() → { port, url(path), dotUrl, markerSha, setScenario(s), close() }
async function start() {
  let scenario = { replies: ['ok'] };
  const sends = [];   // files carried by each Send click
  let port;
  const server = http.createServer((req, res) => {
      if (req.url === '/backend-api/messaging/rooms/r1/files' && req.method === 'POST') { req.resume(); res.statusCode = scenario.uploadStatus || 200; res.setHeader('content-type', 'application/json'); return res.end('{"ok":true}'); }
      // T5030 chips: scenario.files = { <id>: { name, body } } (+ 'decoy' = a png); unknown id → 404 (the chip never resolves)
      { const m = req.url.match(/^\/backend-api\/messaging\/rooms\/r1\/files\/([\w-]+)$/); if (m && req.method === 'GET') {
        const f = m[1] === 'decoy' ? { name: 'decoy.png' } : (scenario.files || {})[m[1]]; if (!f) { res.statusCode = 404; return res.end('{}'); }
        res.setHeader('content-type', 'application/json');
        return res.end(JSON.stringify({ id: m[1], file_id: m[1], status: 'success', permission_set: {}, name: f.name, mime_type: 'text/plain', image_metadata: null, download_url: `http://127.0.0.1:${port}/files/${m[1]}-0000/raw?sig=x` })); } }
      { const m = req.url.match(/^\/files\/([\w-]+)-0000\/raw/); if (m) { const f = (scenario.files || {})[m[1]];
        if (m[1] === 'decoy') { res.setHeader('content-type', 'image/png'); return res.end(PNG); }
        if (!f) { res.statusCode = 404; return res.end('no'); } res.setHeader('content-type', 'text/plain'); return res.end(f.body); } }
      if (req.url === '/sent' && req.method === 'POST') { let b = ''; req.on('data', (d) => { b += d; }); return req.on('end', () => { sends.push(JSON.parse(b || '[]')); res.end('ok'); }); }
      if (req.url === '/scenario') { res.setHeader('content-type', 'application/json'); return res.end(JSON.stringify(scenario)); }
      if (req.url === '/avatars/pv.png' || req.url === '/img/poster.png') { res.setHeader('content-type', 'image/png'); return res.end(PNG); }
      if (req.url === '/img/fake.png') { res.setHeader('content-type', 'image/png'); return res.end('<html>not an image</html>'); }
      if (req.url.startsWith('/dots/agent1~thread1') || req.url.startsWith('/dots/other~thread9')) { res.setHeader('content-type', 'text/html'); return res.end(PAGE(`http://127.0.0.1:${port}/avatars/pv.png`)); }
      if (req.url.startsWith('/dots/gone~x')) { res.statusCode = 302; res.setHeader('location', '/dots/home'); return res.end(); }
      if (req.url.startsWith('/dots/home')) { res.setHeader('content-type', 'text/html'); return res.end('<html><body>home</body></html>'); }
      // T5248 live 9 Dec: the avatar img lands ~2.4 s after the composer; this page adds it 2.5 s after load
      if (req.url.startsWith('/dots/agent1~late-avatar')) { res.setHeader('content-type', 'text/html'); return res.end(PAGE(`http://127.0.0.1:${port}/avatars/pv.png`)
        .replace(/<img alt="" src="([^"]+)"[^>]*>/, '').replace('</body>', `<script>setTimeout(() => { const i = document.createElement('img'); i.alt = ''; i.src = 'http://127.0.0.1:${port}/avatars/pv.png'; document.querySelector('button[aria-label="Open profile menu"]').append(i); }, 2500)</script></body>`)); }
      // T5248 bob diag 9 Dec: a different (Google) avatar first, the account's own avatar ~8 s later; here the src swaps at 2.5 s
      if (req.url.startsWith('/dots/agent1~swap-avatar')) { res.setHeader('content-type', 'text/html'); return res.end(PAGE(`http://127.0.0.1:${port}/img/poster.png`)
        .replace('</body>', `<script>setTimeout(() => { document.querySelector('button[aria-label="Open profile menu"] img').src = 'http://127.0.0.1:${port}/avatars/pv.png'; }, 2500)</script></body>`)); }
      // T5248 security nit: the page moves to ANOTHER thread (own avatar) during the marker poll
      if (req.url.startsWith('/dots/agent1~nav-away')) { res.setHeader('content-type', 'text/html'); return res.end(PAGE(`http://127.0.0.1:${port}/img/poster.png`)
        .replace('</body>', `<script>setTimeout(() => { location.href = '/dots/other~thread9'; }, 1000)</script></body>`)); }
      if (req.url.startsWith('/no-avatar')) { res.setHeader('content-type', 'text/html'); return res.end(PAGE('').replace(/<img alt="" src=""[^>]*>/, '')); }
      if (req.url.startsWith('/wrong-avatar')) { res.setHeader('content-type', 'text/html'); return res.end(PAGE(`http://127.0.0.1:${port}/img/poster.png`)); }
      res.statusCode = 404; res.end('no');
    });
  await new Promise((r) => server.listen(0, '127.0.0.1', r)); port = server.address().port;
  return {
    port, url: (p) => `http://127.0.0.1:${port}${p}`, dotUrl: `http://127.0.0.1:${port}/dots/agent1~thread1`,
    markerSha: crypto.createHash('sha256').update(`http://127.0.0.1:${port}/avatars/pv.png`).digest('hex'),
    setScenario: (s) => { scenario = s; }, close: () => new Promise((r) => server.close(r)), sends,
  };
}
module.exports = { start, PNG, PAGE };
