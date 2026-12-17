'use strict';
/* BackupForge UI smoke by A.R.J: renders every view at desktop/tablet/phone
   sizes with hostile sample data, checks horizontal overflow, navigation,
   preview rendering, XSS escaping, and animation frame budget.
   Run: xvfb-run -a npx electron --no-sandbox tools/ui-smoke.js */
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


  /* ---- OVERFLOW AUDIT (2026-12-17) ----
     Every view at 800x600, 1024x768, 1280x800 and large root font (22px),
     with hostile seeded data: no document horizontal scroll, no visible
     element beyond the viewport, no text container overflowing its frame
     (intentional ellipsis / scrollable wrappers allowed), big numbers
     inside their card. Failure screenshots go to
     ../../desktop-overflow-audit-2026-12-17-shots/backupforge/. */
const AUDIT = `(() => {
  const vw = document.documentElement.clientWidth;
  const out = [];
  const docOver = Math.max(document.documentElement.scrollWidth,
    document.body ? document.body.scrollWidth : 0) - vw;
  if (docOver > 1) out.push('document horizontal overflow ' + docOver + 'px');
  const name = el => {
    let s = el.tagName.toLowerCase();
    if (el.id) s += '#' + el.id;
    if (el.className && typeof el.className === 'string')
      s += '.' + el.className.trim().split(/\\s+/).slice(0, 3).join('.');
    const t = (el.textContent || '').trim().replace(/\\s+/g, ' ').slice(0, 60);
    return s + (t ? ' "' + t + '"' : '');
  };
  const scrollableAncestor = el => {
    for (let p = el.parentElement; p; p = p.parentElement) {
      const o = getComputedStyle(p).overflowX;
      if (o === 'auto' || o === 'scroll' || o === 'hidden' || o === 'clip') return p;
    }
    return null;
  };
  const els = document.querySelectorAll('body *');
  for (const el of els) {
    if (el.closest('#drawer')) {
      const d = document.querySelector('#drawer');
      const dr = d.getBoundingClientRect();
      // Closed off-canvas drawer (incl. mid-transition after a resize).
      if (!d.classList.contains('open') && (d.hidden || dr.right <= 0 ||
          getComputedStyle(d).position === 'fixed')) continue;
    }
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden') continue;
    const r = el.getBoundingClientRect();
    if (!r.width && !r.height) continue;
    const clipped = scrollableAncestor(el);
    if (!clipped && (r.right > vw + 1 || r.left < -1)) {
      out.push('viewport-overflow ' + name(el) +
        ' left=' + Math.round(r.left) + ' right=' + Math.round(r.right) + ' vw=' + vw);
    }
    const tag = el.tagName;
    if (['INPUT', 'SELECT', 'TEXTAREA', 'CANVAS', 'SVG', 'IMG', 'BR'].includes(tag)) continue;
    if (cs.overflowX !== 'visible') continue; // scrollable/ellipsis/clipped by design
    const hasText = [...el.childNodes].some(n =>
      n.nodeType === 3 && n.textContent.trim());
    if (!hasText && !el.children.length) continue;
    if (hasText && el.scrollWidth > el.clientWidth + 1 && el.clientWidth > 0) {
      out.push('text-overflow ' + name(el) + ' scrollW=' + el.scrollWidth +
        ' clientW=' + el.clientWidth);
    }
  }
  // Big numbers / timers must sit fully inside their card and the viewport.
  for (const el of document.querySelectorAll(
      '.big, .value, .stat, .score, #healthScore, #scoreValue')) {
    const cs = getComputedStyle(el);
    if (cs.display === 'none') continue;
    const r = el.getBoundingClientRect();
    if (!r.width) continue;
    const card = el.closest('.card, .panel, .ring, .score-ring');
    if (card) {
      const c = card.getBoundingClientRect();
      if (r.left < c.left - 1 || r.right > c.right + 1)
        out.push('big-number-outside-card ' + name(el) +
          ' left=' + Math.round(r.left) + ' right=' + Math.round(r.right) +
          ' card=' + Math.round(c.left) + '..' + Math.round(c.right));
    }
    if (el.scrollWidth > el.clientWidth + 1)
      out.push('big-number-clipped ' + name(el) + ' scrollW=' + el.scrollWidth +
        ' clientW=' + el.clientWidth);
  }
  return [...new Set(out)].slice(0, 25);
})()`;
  const shotDir = process.env.OVERFLOW_SHOTS || path.join(__dirname, '..', '..',
    'desktop-overflow-audit-2026-12-17-shots', 'backupforge');
  fs.mkdirSync(shotDir, { recursive: true });
  let overflowShots = 0;
  const overflowActions = {
    profiles: [['edit-form', "document.querySelector('[data-edit]')?.click();"]],
    backup: [['preview', "document.querySelector('#planBackup')?.click();"]],
    snapshots: [['list', "document.querySelector('#loadSnaps')?.click();"],
      ['restore-preview', "const t=document.querySelector('#restoreTarget'); if(t) t.value='/home/user/Recovered'; document.querySelector('#planRestore')?.click();"]],
  };
  async function overflowAudit(label) {
    const violations = await js(AUDIT);
    check('overflow ' + label, Array.isArray(violations) && !violations.length,
      violations && violations.length ? violations.join(' | ') : '');
    if (violations && violations.length && overflowShots < 40) {
      overflowShots++;
      const file = path.join(shotDir, label.replace(/[^a-z0-9]+/gi, '_') + '.png');
      try { fs.writeFileSync(file, (await win.capturePage()).toPNG()); } catch {}
    }
  }
  for (const [w, h, font] of [[800, 600, ''], [1024, 768, ''], [1280, 800, ''],
      [800, 600, '22px'], [1280, 800, '22px']]) {
    win.setSize(w, h); await sleep(280);
    await js(`document.documentElement.style.fontSize = '${font}'`);
    await sleep(180);
    const tag = `@${w}x${h}${font ? ' font22' : ''}`;
    for (const v of views) {
      await js(`(async () => {
        const btn = document.querySelector('[data-view="${v}"]');
        if (!btn) return;
        const r = btn.getBoundingClientRect();
        if (!(r.width > 0 && r.left >= -1 &&
            r.right <= document.documentElement.clientWidth + 1)) {
          document.querySelector('#menuBtn')?.click();
          await new Promise(r2 => setTimeout(r2, 350));
        }
        document.querySelector('[data-view="${v}"]')?.click();
      })()`);
      await sleep(450);
      await overflowAudit(`${v} ${tag}`);
      for (const [stepLabel, code] of (overflowActions[v] || [])) {
        await js(`(() => { try { ${code} } catch (e) {} })()`);
        await sleep(500);
        await overflowAudit(`${v}+${stepLabel} ${tag}`);
      }
      // Leave any edit form / modal so the next view starts clean.
      await js(`document.dispatchEvent(new KeyboardEvent('keydown',
        { key: 'Escape', bubbles: true }));
        document.querySelector('#pfCancel')?.click();`);
      await sleep(200);
    }
  }
  await js(`document.documentElement.style.fontSize = ''`);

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
