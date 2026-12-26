/* A.R.J links by A.R.J: menu-only (user law 2026-12-26). The
   menu/sidebar is always open on desktop (hidden overlay drawer on
   narrow), so no bottom footer bar in any state; the one icon set
   + © A.R.J live in the menu footer, strip reclaimed. */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
const root = path.join(import.meta.dirname, '..');
const read = f => fs.readFileSync(path.join(root, f), 'utf8');
const URLS = ['https://github.com/ARJ-CODEX', 'https://arj-apps.pages.dev', 'https://arj-donate.pages.dev'];

test('A.R.J links: one menu set, exact URLs/order, copy, no footer bar', () => {
  const html = read('index.html');
  const navs = html.match(/<nav class="arj-links"[\s\S]*?<\/nav>/g) || [];
  assert.equal(navs.length, 1, 'exactly one A.R.J icon set (menu-only)');
  assert.deepEqual([...navs[0].matchAll(/href="([^"]+)"/g)].map(m => m[1]), URLS);
  assert.match(navs[0], /src="arj-home\.webp"/);
  assert.match(navs[0], /src="arj-donate\.webp"/);
  assert.equal((navs[0].match(/target="_blank" rel="noopener noreferrer"/g) || []).length, 3);
  assert.doesNotMatch(html, /arj-footer/, 'no footer bar in any state');
  assert.equal((html.match(/<p class="arj-copy">© A\.R\.J<\/p>/g) || []).length, 1);
  assert.doesNotMatch(html, /©\s*\d{4}/, 'copyright carries no year');
  assert.ok(html.indexOf('drawer-foot') < html.indexOf('class="arj-links"'),
    'icon set inside the menu footer');
});

test('A.R.J links: 46px circular icons, strip reclaimed, reduced motion', () => {
  const css = read('style.css');
  assert.match(css, /\.arj-links a\{width:46px;height:46px;flex:none;border-radius:50%/);
  assert.doesNotMatch(css, /arj-footer/, 'footer bar removed in all states');
  assert.doesNotMatch(css, /--arj-strip:calc\(82px/, 'reserved strip reclaimed');
  if (css.includes('--arj-strip:'))
    assert.match(css, /--arj-strip:0px/, 'strip stays zero');
  assert.match(css, /@media\(prefers-reduced-motion:reduce\)\{\.arj-links a\{transition:none\}\}/);
});

test('A.R.J links: local assets packaged, external open allowlisted', () => {
  for (const asset of ['arj-home.webp', 'arj-donate.webp']) {
    const buf = fs.readFileSync(path.join(root, asset));
    assert.equal(buf.subarray(0, 4).toString(), 'RIFF', asset + ' is a WebP');
    assert.equal(buf.subarray(8, 12).toString(), 'WEBP');
  }
  const pkg = JSON.parse(read('package.json'));
  for (const asset of ['arj-home.webp', 'arj-donate.webp'])
    assert.ok(pkg.build.files.includes(asset), asset + ' in electron-builder files');
  const main = read('main.js');
  for (const url of URLS) assert.ok(main.includes(`'${url}'`), url + ' allowlisted in main');
  assert.match(main, /setWindowOpenHandler/);
  assert.match(main, /shell\.openExternal\(url\)/);
  assert.match(main, /return \{ action: 'deny' \};/, 'no in-app navigation to external sites');
});
