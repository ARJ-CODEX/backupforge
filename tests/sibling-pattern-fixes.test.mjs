import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { runChild } = require('../run-child.js');
const rootDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

/* Sibling-pattern follow-up (2026-12-23): patterns the SystemForge round
   found in BackupForge. Each test fails on the pre-fix source. */

test('sibling: multi-byte UTF-8 split across pipe chunks is not corrupted', async () => {
  // Child writes stdout/stderr bytes in delayed slices that cut multi-byte
  // characters in half, forcing separate 'data' chunks mid-character.
  const code = `
    const out = Buffer.from('héllo→✓پایان', 'utf8');
    const err = Buffer.from('خطا→é', 'utf8');
    process.stdout.write(out.subarray(0, 2));
    process.stderr.write(err.subarray(0, 3));
    setTimeout(() => {
      process.stdout.write(out.subarray(2, 6));
      process.stderr.write(err.subarray(3, 5));
      setTimeout(() => {
        process.stdout.end(out.subarray(6));
        process.stderr.end(err.subarray(5));
      }, 80);
    }, 80);`;
  const r = await runChild(process.execPath, ['-e', code]);
  assert.equal(r.code, 0);
  assert.equal(r.out, 'héllo→✓پایان');
  assert.equal(r.err, 'خطا→é');
  assert.ok(!r.out.includes('�') && !r.err.includes('�'));
});

test('sibling: trailing incomplete UTF-8 sequence flushes as one replacement char', async () => {
  const code = `process.stdout.end(Buffer.from([0x61, 0xc3]));`; // 'a' + half of é
  const r = await runChild(process.execPath, ['-e', code]);
  assert.equal(r.out, 'a�');
});

test('sibling: confirmModal refuses reentry and restores focus', async () => {
  const src = fs.readFileSync(path.join(rootDir, 'app.js'), 'utf8');
  const start = src.indexOf('function confirmModal');
  const end = src.indexOf('\nfunction fileList', start);
  assert.ok(start >= 0 && end > start, 'confirmModal found in app.js');
  const decl = src.match(/let modalOpen = false;/);
  assert.ok(decl, 'modalOpen guard state declared');

  // Minimal fake DOM: enough for confirmModal's real code to run.
  const opener = { name: 'opener', focus() { document.activeElement = opener; } };
  const buttons = {};
  const mkBtn = name => ({
    name, handlers: {},
    addEventListener(ev, fn) { this.handlers[ev] = fn; },
    focus() { document.activeElement = this; },
    click() { this.handlers.click(); },
  });
  const modalRoot = {
    _html: '',
    set innerHTML(v) {
      this._html = v;
      buttons.cancel = mkBtn('cancel');
      buttons.ok = mkBtn('ok');
      buttons.back = mkBtn('back');
    },
    get innerHTML() { return this._html; },
    querySelector(sel) {
      if (sel.includes('cancel')) return buttons.cancel;
      if (sel.includes('ok')) return buttons.ok;
      return buttons.back;
    },
  };
  const keyHandlers = new Set();
  const document = {
    activeElement: opener,
    contains: el => el === opener,
    addEventListener: (ev, fn) => { if (ev === 'keydown') keyHandlers.add(fn); },
    removeEventListener: (ev, fn) => { keyHandlers.delete(fn); },
  };
  const sandbox = {
    document,
    $: sel => (sel === '#modalRoot' ? modalRoot : null),
    esc: v => String(v),
    Promise,
  };
  vm.createContext(sandbox);
  vm.runInContext(`${decl[0]}\n${src.slice(start, end)}\nthis.confirmModal = confirmModal;`, sandbox);

  const first = sandbox.confirmModal({ title: 'First?', bodyHtml: '<p>x</p>', confirmLabel: 'Yes' });
  assert.equal(document.activeElement, buttons.cancel, 'focus moves to Cancel');
  // Second call while open: refused as cancel, first modal untouched.
  const second = await sandbox.confirmModal({ title: 'Second?', bodyHtml: '', confirmLabel: 'Yes' });
  assert.equal(second, false);
  assert.match(modalRoot.innerHTML, /First\?/);
  assert.doesNotMatch(modalRoot.innerHTML, /Second\?/);
  buttons.ok.click();
  assert.equal(await first, true, 'first promise still resolves from its own modal');
  assert.equal(document.activeElement, opener, 'focus restored to opener');
  assert.equal(modalRoot.innerHTML, '');

  // Guard resets: a later confirm opens, cancels, and restores focus again.
  const third = sandbox.confirmModal({ title: 'Third?', bodyHtml: '', confirmLabel: 'Yes' });
  assert.match(modalRoot.innerHTML, /Third\?/);
  buttons.cancel.click();
  assert.equal(await third, false);
  assert.equal(document.activeElement, opener);
  assert.equal(keyHandlers.size, 0, 'key handler removed on close');

  // Escape cancels the modal (Back law) and restores focus.
  const fourth = sandbox.confirmModal({ title: 'Fourth?', bodyHtml: '', confirmLabel: 'Yes' });
  assert.equal(keyHandlers.size, 1);
  for (const fn of [...keyHandlers])
    fn({ key: 'Escape', preventDefault() {}, stopPropagation() {} });
  assert.equal(await fourth, false);
  assert.equal(modalRoot.innerHTML, '');
  assert.equal(document.activeElement, opener);
  assert.equal(keyHandlers.size, 0);
});

test('sibling: main denies Electron permissions and webview attach', () => {
  const main = fs.readFileSync(path.join(rootDir, 'main.js'), 'utf8');
  assert.match(main, /on\('will-attach-webview', e => e\.preventDefault\(\)\)/);
  assert.match(main, /setPermissionRequestHandler\(\(_wc, _permission, callback\) => callback\(false\)\)/);
  assert.match(main, /setPermissionCheckHandler\(\(\) => false\)/);
  // Deny-all is only safe because the renderer uses no permission-gated APIs.
  const renderer = fs.readFileSync(path.join(rootDir, 'app.js'), 'utf8') +
    fs.readFileSync(path.join(rootDir, 'index.html'), 'utf8');
  assert.doesNotMatch(renderer, /Notification|getUserMedia|geolocation|<webview|clipboard/);
});
