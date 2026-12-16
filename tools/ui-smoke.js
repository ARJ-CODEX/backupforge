'use strict';
/* BackupForge UI smoke by A.R.J: renders every view at desktop/tablet/phone
   sizes with hostile sample data, checks horizontal overflow, navigation,
   preview rendering, XSS escaping, and animation frame budget.
   Run: xvfb-run -a npx electron tools/ui-smoke.js */
const { app, BrowserWindow } = require('electron');
const path = require('path');
const fs = require('fs');

const sleep = ms => new Promise(r => setTimeout(r, ms));
let failures = 0;
function check(name, cond, detail = '') {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
  if (!cond) failures++;
}

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    width: 1180, height: 800, show: true,
    webPreferences: {
      preload: path.join(__dirname, 'ui-stub-preload.js'),
      contextIsolation: true, nodeIntegration: false, sandbox: true,
    },
  });
  await win.loadFile(path.join(__dirname, '..', 'index.html'));
  await sleep(700);
  const js = code => win.webContents.executeJavaScript(code);

  check('overview renders profile', await js(`document.body.innerText.includes('Overdue')`));
  check('no script injection from profile name', await js(`!document.querySelector('#content script')`));

  const sizes = [[1180, 800], [860, 900], [700, 900], [420, 850], [360, 740]];
  const views = ['overview', 'profiles', 'backup', 'snapshots', 'schedule', 'guide', 'pro', 'settings'];
  for (const [w, h] of sizes) {
    win.setSize(w, h);
    await sleep(250);
    for (const v of views) {
      await js(`document.querySelector('[data-view="${v}"]')?.click()`);
      await sleep(160);
      const overflow = await js(`Math.max(document.documentElement.scrollWidth, document.body.scrollWidth) - document.documentElement.clientWidth`);
      check(`no horizontal overflow ${v} @${w}px`, overflow <= 1, `overflow ${overflow}px`);
    }
  }

  // Backup preview journey.
  win.setSize(1180, 800); await sleep(250);
  await js(`document.querySelector('[data-view="backup"]').click()`);
  await sleep(200);
  await js(`document.querySelector('#planBackup').click()`);
  await sleep(400);
  check('backup preview renders counts', await js(`document.body.innerText.includes('Preview') && document.body.innerText.includes('Unchanged')`));
  check('hostile filename escaped in preview', await js(
    `document.body.innerText.includes('<script>alert(1)</script>.txt') && !document.querySelector('#content script')`));

  // Snapshots + restore preview journey.
  await js(`document.querySelector('[data-view="snapshots"]').click()`);
  await sleep(200);
  await js(`document.querySelector('#loadSnaps').click()`);
  await sleep(400);
  check('snapshot list renders', await js(`document.body.innerText.includes('2026-12-15_200500')`));
  await js(`document.querySelector('#restoreTarget').value='/home/user/Recovered'; document.querySelector('#planRestore').click()`);
  await sleep(400);
  check('restore preview renders', await js(`document.body.innerText.includes('Restore preview')`));

  // Hamburger at phone size.
  win.setSize(380, 800); await sleep(300);
  check('hamburger visible at 380px', await js(
    `getComputedStyle(document.querySelector('#menuBtn')).display !== 'none'`));
  await js(`document.querySelector('#menuBtn').click()`);
  await sleep(450);
  check('drawer opens', await js(`document.querySelector('#drawer').classList.contains('open')`));
  await js(`document.querySelector('[data-view="guide"]').click()`);
  await sleep(300);
  check('drawer closes after navigation', await js(`!document.querySelector('#drawer').classList.contains('open')`));

  // Animation frame budget while switching views.
  win.setSize(1180, 800); await sleep(250);
  const frames = await js(`new Promise(resolve => {
    const times = []; let last = performance.now();
    function tick(now) { times.push(now - last); last = now;
      if (times.length < 50) requestAnimationFrame(tick); else resolve(times); }
    requestAnimationFrame(tick);
    const views = ['profiles','backup','snapshots','guide','overview'];
    views.forEach((v, i) => setTimeout(() =>
      document.querySelector('[data-view="' + v + '"]')?.click(), i * 120));
  })`);
  const idle = await js(`new Promise(resolve => {
    const times = []; let last = performance.now();
    function tick(now) { times.push(now - last); last = now;
      if (times.length < 50) requestAnimationFrame(tick); else resolve(times); }
    requestAnimationFrame(tick);
  })`);
  const idleSorted = [...idle].sort((a, b) => a - b);
  const idleP95 = idleSorted[Math.floor(idleSorted.length * 0.95)];
  console.log(`      idle frame p95 ${idleP95.toFixed(1)}ms (environment baseline)`);
  const sorted = [...frames].sort((a, b) => a - b);
  const p95 = sorted[Math.floor(sorted.length * 0.95)];
  check('view-switch frames within 2.5x idle baseline (headless software rendering)',
    p95 < Math.max(50, idleP95 * 2.5), `p95 ${p95.toFixed(1)}ms vs idle ${idleP95.toFixed(1)}ms, max ${Math.max(...frames).toFixed(1)}ms`);

  // Reduced motion toggle.
  await js(`document.querySelector('#reduceMotion').click()`);
  await sleep(200);
  check('reduce-motion class applied', await js(`document.body.classList.contains('reduce-motion')`));

  // Screenshot for visual inspection.
  win.setSize(1180, 800);
  await js(`document.querySelector('[data-view="overview"]').click()`);
  await sleep(500);
  const img = await win.capturePage();
  const shot = path.join(__dirname, '..', 'ui-smoke-overview.png');
  fs.writeFileSync(shot, img.toPNG());
  console.log(`screenshot: ${shot}`);

  console.log(failures ? `\nUI smoke: ${failures} FAILURES` : '\nUI smoke: all checks passed');
  app.exit(failures ? 1 : 0);
});
