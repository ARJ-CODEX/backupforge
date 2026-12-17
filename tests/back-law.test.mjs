import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { EventEmitter } from 'node:events';
const require = createRequire(import.meta.url);
const { exitDialogOptions, isSmokeRun, killChildrenAndWait, waitUntil, installBackLaw } =
  require('../back-law.js');

test('back law: root exit always asks Stay/Exit with Stay as default', () => {
  const o = exitDialogOptions({ appName: 'TestForge' });
  assert.deepEqual(o.buttons, ['Stay', 'Exit']);
  assert.equal(o.defaultId, 0);
  assert.equal(o.cancelId, 0);
  assert.match(o.message, /Exit TestForge\?/);
});

test('back law: dirty and running states get stronger wording', () => {
  const dirty = exitDialogOptions({ appName: 'TestForge', dirty: true });
  assert.match(dirty.message, /unsaved changes/);
  assert.equal(dirty.type, 'warning');
  const running = exitDialogOptions({ appName: 'TestForge', running: true, detail: 'A backup is running.' });
  assert.match(running.message, /work is running/);
  assert.match(running.detail, /A backup is running\./);
  const both = exitDialogOptions({ appName: 'TestForge', dirty: true, running: true });
  assert.match(both.detail, /stop the running operation and discard/);
});

test('back law: smoke runs bypass the prompt, normal runs do not', () => {
  assert.equal(isSmokeRun({}, ['electron', '.', '--smoke']), true);
  assert.equal(isSmokeRun({ APP_SIMULATE: '1' }, ['electron', '.']), true);
  assert.equal(isSmokeRun({ APP_SIMULATE: '0' }, ['electron', '.']), false);
  assert.equal(isSmokeRun({}, ['electron', '.']), false);
});

test('back law: killChildrenAndWait terms, then kills survivors, leaves none', async () => {
  const polite = new EventEmitter();
  polite.exitCode = null;
  polite.kill = sig => { polite.exitCode = 0; polite.emit('exit', 0); return true; };
  const stubborn = new EventEmitter();
  stubborn.exitCode = null;
  const signals = [];
  stubborn.kill = sig => {
    signals.push(sig);
    if (sig === 'SIGKILL') { stubborn.exitCode = null; stubborn.emit('exit', null); }
    return true;
  };
  const children = new Set([polite, stubborn]);
  await killChildrenAndWait(children, { termMs: 30, killMs: 30 });
  assert.deepEqual(signals, ['SIGTERM', 'SIGKILL']);
  assert.equal(children.size, 0);
});

test('back law: waitUntil resolves when cleanup finishes', async () => {
  let done = false;
  setTimeout(() => { done = true; }, 40);
  assert.equal(await waitUntil(() => done, 2000, 10), true);
  assert.equal(await waitUntil(() => false, 60, 10), false);
});

test('back law: close is prevented, Stay keeps the window, Exit cleans up then closes', async () => {
  let answer = 0;
  let cleaned = false;
  const dialog = { showMessageBox: async () => ({ response: answer }) };
  const handlers = {};
  const ipcMain = { handle: (channel, fn) => { handlers[channel] = fn; } };
  const law = installBackLaw({
    app: { quit() {} }, dialog, ipcMain, appName: 'TestForge',
    getRunning: () => false, runningDetail: '',
    cleanup: async () => { cleaned = true; },
  });
  const win = new EventEmitter();
  win.isDestroyed = () => false;
  let closed = 0;
  win.close = () => {
    const event = { prevented: false, preventDefault() { this.prevented = true; } };
    win.emit('close', event);
    if (!event.prevented) closed++;
  };
  law.guard(win);
  handlers['back-law:state']({}, { dirty: true, running: false, detail: 'Unsaved.' });
  win.close(); // Stay
  await new Promise(r => setTimeout(r, 30));
  assert.equal(closed, 0);
  assert.equal(cleaned, false);
  answer = 1;
  win.close(); // Exit
  await new Promise(r => setTimeout(r, 30));
  assert.equal(cleaned, true);
  assert.equal(closed, 1);
  assert.equal(law.isConfirmed(), true);
});
