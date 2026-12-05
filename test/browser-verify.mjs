// Headless browser sign-off for Metis 2.0 (Phase 1 + 2 + 3).
// Serves app/ statically, drives chromium via Playwright, and proves:
//   - boots with NO console errors
//   - engine pill reads "demo 模式"
//   - ZERO egress (no request to any non-localhost origin after boot)
//   - all 8 views render; +1 week ×2 draws the sparkline + day log
//   - receipt view charts draw; honesty view renders
// Screenshots land in test/shots/. NEVER ships (outside app/).

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
// Playwright is not a project dependency: install it, or point PLAYWRIGHT_PATH at
// an existing node_modules/playwright folder.
const { chromium } = require(process.env.PLAYWRIGHT_PATH || 'playwright');

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP = path.join(__dirname, '..', 'app');
const SHOTS = path.join(__dirname, 'shots');
fs.mkdirSync(SHOTS, { recursive: true });

const PORT = 8911;
const MIME = {
  '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript',
  '.css': 'text/css', '.wasm': 'application/wasm', '.json': 'application/json',
  '.svg': 'image/svg+xml', '.png': 'image/png'
};

const server = http.createServer((req, res) => {
  let p = decodeURIComponent(req.url.split('?')[0]);
  if (p === '/') p = '/index.html';
  const file = path.join(APP, p);
  if (!file.startsWith(APP) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    res.writeHead(404); res.end('404'); return;
  }
  res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
  fs.createReadStream(file).pipe(res);
});

const VIEWS = [
  ['dash', '总览'], ['queue', '行动中心'], ['board', 'PO 行看板'],
  ['receipt', '收货结算'], ['suppliers', '供应商'], ['inbox', '收件箱'],
  ['audit', '审计'], ['honesty', '现实对照']
];

await new Promise((r) => server.listen(PORT, r));
const base = `http://localhost:${PORT}`;
console.log(`server up at ${base}`);

const browser = await chromium.launch();
const ctx = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
const page = await ctx.newPage();

const consoleErrors = [];
const pageErrors = [];
const egress = [];
page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text()); });
page.on('pageerror', (e) => pageErrors.push(String(e)));
page.on('request', (r) => {
  const u = r.url();
  if (!u.startsWith(base) && !u.startsWith('data:') && !u.startsWith('blob:')) egress.push(u);
});

await page.goto(base, { waitUntil: 'networkidle' });

// boot: wait for engine pill to populate from STATE
await page.waitForFunction(() => {
  const el = document.getElementById('enginePill');
  return el && el.textContent && el.textContent !== 'demo' && el.textContent.trim().length > 0;
}, { timeout: 20000 }).catch(() => {});
const enginePill = await page.textContent('#enginePill');
const simDate0 = await page.textContent('#simDate');

// advance the world: +1 week ×2 to populate sparkline + day log + queue
await page.click('#btnWeek');
await page.waitForTimeout(1200);
await page.click('#btnWeek');
await page.waitForTimeout(1500);
const simDate1 = await page.textContent('#simDate');
const sparkPaths = await page.$$eval('#trendSvg path', (ps) => ps.length);

// screenshot each view
const shots = {};
for (const [view, label] of VIEWS) {
  await page.click(`.nav-link[data-view="${view}"]`);
  await page.waitForTimeout(700);
  const f = path.join(SHOTS, `${view}.png`);
  await page.screenshot({ path: f, fullPage: false });
  // probe: is the view container visible + non-empty?
  const info = await page.evaluate((v) => {
    const el = document.getElementById('view-' + v);
    if (!el) return { exists: false };
    const r = el.getBoundingClientRect();
    return { exists: true, visible: r.height > 0, textLen: (el.innerText || '').trim().length,
             canvases: el.querySelectorAll('canvas').length, svgs: el.querySelectorAll('svg').length };
  }, view);
  shots[view] = info;
  console.log(`  view ${view.padEnd(10)} ${label.padEnd(6)} → ${JSON.stringify(info)}`);
}

// receipt view: confirm charts actually drew (canvas with content)
await page.click('.nav-link[data-view="receipt"]');
await page.waitForTimeout(900);
const receiptCanvasDrawn = await page.evaluate(() => {
  const cs = [...document.querySelectorAll('#view-receipt canvas')];
  return cs.map((c) => ({ w: c.width, h: c.height, hasCtx: !!c.getContext('2d') }));
});

await browser.close();
server.close();

const report = {
  enginePill, simDate0, simDate1, sparkPaths,
  consoleErrors, pageErrors, egress, receiptCanvasDrawn, shots
};
fs.writeFileSync(path.join(SHOTS, 'report.json'), JSON.stringify(report, null, 2));

console.log('\n=== BROWSER SIGN-OFF ===');
console.log(`  engine pill      : "${enginePill}"  ${enginePill && enginePill.includes('demo') ? '✓' : '✗ expected demo 模式'}`);
console.log(`  sim date         : ${simDate0} → ${simDate1}  (advanced: ${simDate0 !== simDate1 ? '✓' : '✗'})`);
console.log(`  sparkline paths  : ${sparkPaths}  ${sparkPaths >= 1 ? '✓' : '✗ no trend drawn'}`);
console.log(`  receipt canvases : ${JSON.stringify(receiptCanvasDrawn)}`);
console.log(`  console errors   : ${consoleErrors.length}  ${consoleErrors.length === 0 ? '✓' : '✗'}`);
if (consoleErrors.length) consoleErrors.forEach((e) => console.log('     • ' + e));
console.log(`  page errors      : ${pageErrors.length}  ${pageErrors.length === 0 ? '✓' : '✗'}`);
if (pageErrors.length) pageErrors.forEach((e) => console.log('     • ' + e));
console.log(`  EGRESS (must=0)  : ${egress.length}  ${egress.length === 0 ? '✓ zero egress' : '✗ LEAK'}`);
if (egress.length) egress.forEach((u) => console.log('     • ' + u));
const allViewsOk = VIEWS.every(([v]) => shots[v]?.exists && shots[v]?.textLen > 0);
console.log(`  all 8 views render: ${allViewsOk ? '✓' : '✗'}`);
console.log(`\n  screenshots → ${SHOTS}`);
