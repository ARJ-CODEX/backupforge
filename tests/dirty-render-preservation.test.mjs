import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

/* Dirty-render preservation (Qwen fresh4 B15 + B3 follow-up): the
   focus/visibility refresh that adopts a scheduled run's state from
   disk, and every other rerender (snapshot load, failed preview, job
   completion), must not wipe unsaved restore/profile input, prune
   selections, focus, or text selection — while clean fields and
   non-form state still show the fresh external state. Runs the real
   renderer in Electron against a mutable stub bridge, so the external
   state change between rerenders is genuine. */
test('dirty input, focus and selection survive external refresh and rerenders',
  { timeout: 120000 }, async t => {
    let electronBin = null;
    try { electronBin = require('electron'); } catch {}
    if (typeof electronBin !== 'string' || !fs.existsSync(electronBin))
      return t.skip('electron binary not installed');
    const hasXvfb = spawnSync('which', ['xvfb-run']).status === 0;
    if (!process.env.DISPLAY && !hasXvfb) return t.skip('no display and no xvfb-run');

    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'bf-dirty-render-'));
    const preload = path.join(dir, 'preload.cjs');
    const harness = path.join(dir, 'harness.cjs');
    await fsp.writeFile(preload, `
      const { contextBridge } = require('electron');
      const mkProfile = (id, name) => ({
        id, name, sources: ['/home/user/Documents'], destination: '/media/user/Disk',
        excludes: ['.cache'], schedule: { frequency: 'daily', time: '20:00', weekday: 0 },
        keepSnapshots: 10, verifyAfterBackup: true, createdAt: '2026-12-01T10:00:00Z',
        lastRunAt: '2026-12-15T20:05:00Z', lastSnapshot: 'snap-a2',
        scheduleInfo: { state: 'ok', overdue: false, nextDue: '2026-12-25T20:00:00Z' },
      });
      const profiles = [mkProfile('p1', 'Alpha'), mkProfile('p2', 'Beta')];
      let failPlanRestore = false;
      let saveDelay = 0, planRestoreDelay = 0, planRestoreCalls = 0;
      const delay = ms => new Promise(r => setTimeout(r, ms));
      const ok = data => Promise.resolve({ ok: true, data });
      contextBridge.exposeInMainWorld('backupForge', {
        state: () => ok({
          profiles: profiles.map(p => ({ ...p })), history: [], historyTotal: 0,
          historyLimit: 50, historyTruncated: false, settings: { reduceMotion: false },
          home: '/home/user', suggestions: ['/home/user/Documents'],
          hashEngineAvailable: false, version: '1.0.4',
        }),
        setSettings: r => ok({ reduceMotion: r }),
        pickFolder: () => ok({ path: null }),
        saveProfile: async p => { await delay(saveDelay); return { ok: true, data: { ...profiles[0], ...p } }; },
        deleteProfile: () => ok({ deleted: 'p1', note: 'kept' }),
        planBackup: () => ok({ token: 't', summary: {} }),
        runBackup: () => ok({ jobId: 'j1' }),
        cancelJob: () => ok({ cancelling: true }),
        snapshots: id => ok({
          profileDir: '/media/user/Disk/BackupForge-' + id,
          snapshots: (id === 'p1' ? ['snap-a2', 'snap-a1'] : ['snap-b1']).map(name => ({
            name, createdAt: '2026-12-15T20:05:00Z', fileCount: 3, totalBytes: 300,
            manifestOk: true, verifiedAt: null,
          })),
          partials: [],
        }),
        verify: () => ok({ ok: true, checked: 3, mismatches: [], missing: [] }),
        planRestore: async (id, snapshot, target) => {
          planRestoreCalls++;
          await delay(planRestoreDelay);
          return failPlanRestore
          ? { ok: false, error: 'Snapshot not found (stub failure).' }
          : { ok: true, data: { token: 't2', summary: {
              snapshot, target, createCount: 1, overwriteCount: 0, identicalCount: 0,
              blocked: [], blockedCount: 0, blockedTruncated: false, sampleLimit: 200,
              createTruncated: false, overwriteTruncated: false, bytesToWrite: 10,
              create: [{ rel: 'a.txt', size: 10 }], overwrite: [],
            } } };
        },
        runRestore: () => ok({ jobId: 'j2' }),
        prune: () => ok({ removed: [], refused: [] }),
        timer: () => ok({ installed: false, active: false }),
        openFolder: () => ok({ opened: '/tmp' }),
        onProgress: () => {}, onJobDone: () => {}, reportExitState: () => {},
      });
      contextBridge.exposeInMainWorld('__bfTest', {
        setProfile: (id, patch) => Object.assign(profiles.find(p => p.id === id), patch),
        setFailPlanRestore: v => { failPlanRestore = !!v; },
        setSaveDelay: v => { saveDelay = v; },
        setPlanRestoreDelay: v => { planRestoreDelay = v; },
        planRestoreCalls: () => planRestoreCalls,
      });
    `);
    await fsp.writeFile(harness, `
      const { app, BrowserWindow } = require('electron');
      const path = require('path');
      const [rootDir, preloadPath] = process.argv.slice(-2);
      app.whenReady().then(async () => { try {
        const win = new BrowserWindow({ width: 1100, height: 800, show: true,
          webPreferences: { preload: preloadPath, contextIsolation: true,
            nodeIntegration: false, sandbox: true } });
        const errors = [];
        win.webContents.on('console-message', (e, level, message) => {
          if (level >= 3) errors.push(message);
        });
        await win.loadFile(path.join(rootDir, 'index.html'));
        await new Promise(r => setTimeout(r, 700));
        const checks = await win.webContents.executeJavaScript(\`
          (async () => {
            const checks = [];
            const check = (name, cond, detail = '') =>
              checks.push({ name, pass: !!cond, detail: String(detail) });
            const sleep = ms => new Promise(r => setTimeout(r, ms));
            const $ = s => document.querySelector(s);
            const nav = async v => { document.querySelector('[data-view="' + v + '"]').click(); await sleep(250); };
            const focusRefresh = async () => {
              await sleep(1150); // focusRefresh throttle is 1s
              window.dispatchEvent(new Event('focus'));
              await sleep(400);
            };
            try {
              /* Restore form: clean default, then dirty target + prune
                 selection survive an external focus refresh. */
              await nav('snapshots');
              $('#loadSnaps').click(); await sleep(400);
              check('clean restoreSnap picks newest snapshot default',
                $('#restoreSnap').value === 'snap-a2', $('#restoreSnap').value);
              const target = $('#restoreTarget');
              target.focus();
              target.value = '/home/user/My Restore';
              target.setSelectionRange(5, 9);
              document.querySelector('.pruneBox[value="snap-a1"]').checked = true;
              window.__bfTest.setProfile('p1', { name: 'Alpha External' });
              await focusRefresh();
              check('dirty restore target survives focus refresh',
                $('#restoreTarget').value === '/home/user/My Restore', $('#restoreTarget').value);
              check('focus stays in restore target',
                document.activeElement && document.activeElement.id === 'restoreTarget',
                document.activeElement && document.activeElement.id);
              check('text selection survives focus refresh',
                $('#restoreTarget').selectionStart === 5 && $('#restoreTarget').selectionEnd === 9,
                $('#restoreTarget').selectionStart + '-' + $('#restoreTarget').selectionEnd);
              check('prune selection survives focus refresh',
                document.querySelector('.pruneBox[value="snap-a1"]').checked);
              check('non-form state still updates (profile renamed externally)',
                $('#snapProfile').textContent.includes('Alpha External'),
                $('#snapProfile').textContent);
              check('restore snapshot value survives focus refresh',
                $('#restoreSnap').value === 'snap-a2', $('#restoreSnap').value);

              /* Snapshot reload rerender keeps the typed target. Focus
                 the button first: a synthetic click alone does not move
                 focus the way a real mouse/keyboard activation does. */
              $('#loadSnaps').focus();
              $('#loadSnaps').click(); await sleep(400);
              check('dirty restore target survives snapshot reload',
                $('#restoreTarget').value === '/home/user/My Restore', $('#restoreTarget').value);
              check('focus restored to Load snapshots button',
                document.activeElement && document.activeElement.id === 'loadSnaps',
                document.activeElement && document.activeElement.id);

              /* Failed restore preview rerender keeps typed input. */
              window.__bfTest.setFailPlanRestore(true);
              $('#planRestore').click(); await sleep(400);
              check('dirty restore target survives failed preview',
                $('#restoreTarget').value === '/home/user/My Restore', $('#restoreTarget').value);
              check('restore snapshot survives failed preview',
                $('#restoreSnap').value === 'snap-a2', $('#restoreSnap').value);
              window.__bfTest.setFailPlanRestore(false);

              /* Draft survives navigation; no bleed across profiles. */
              await nav('overview');
              await nav('snapshots');
              check('restore draft survives navigation away and back',
                $('#restoreTarget').value === '/home/user/My Restore', $('#restoreTarget').value);
              const snapSel = $('#snapProfile');
              snapSel.focus();
              snapSel.value = 'p2';
              snapSel.dispatchEvent(new Event('change'));
              await sleep(300);
              check('restore target does not bleed into another profile',
                $('#restoreTarget').value === '', $('#restoreTarget').value);
              check('prune selection does not bleed into another profile',
                !document.querySelector('.pruneBox:checked'));
              check('focus restored to profile select after switch',
                document.activeElement && document.activeElement.id === 'snapProfile',
                document.activeElement && document.activeElement.id);
              $('#loadSnaps').click(); await sleep(400);
              check('clean restoreSnap picks other profile default',
                $('#restoreSnap').value === 'snap-b1', $('#restoreSnap').value);
              $('#restoreTarget').value = '/home/user/Beta Restore';
              const snapSel2 = $('#snapProfile');
              snapSel2.value = 'p1';
              snapSel2.dispatchEvent(new Event('change'));
              await sleep(300);
              check('per-profile restore draft returns on switch back',
                $('#restoreTarget').value === '/home/user/My Restore', $('#restoreTarget').value);

              /* Profile editor: clean fields update externally, dirty
                 fields + focus + selection survive, dirty state is
                 not re-baselined away. */
              await nav('profiles');
              document.querySelector('[data-edit="p1"]').click(); await sleep(300);
              check('profile form opens with saved values',
                $('#pfDest').value === '/media/user/Disk', $('#pfDest').value);
              window.__bfTest.setProfile('p1',
                { name: 'Alpha Renamed', destination: '/media/user/Disk2' });
              await focusRefresh();
              check('clean profile fields show fresh external state',
                $('#pfName').value === 'Alpha Renamed' && $('#pfDest').value === '/media/user/Disk2',
                $('#pfName').value + ' | ' + $('#pfDest').value);
              $('#pfName').value = 'Alpha Edited';
              const sources = $('#pfSources');
              sources.focus();
              sources.value = '/home/user/Documents\\\\n/home/user/Pictures';
              sources.setSelectionRange(3, 7);
              window.__bfTest.setProfile('p1', { destination: '/media/user/Disk3' });
              await focusRefresh();
              check('dirty profile name survives focus refresh',
                $('#pfName').value === 'Alpha Edited', $('#pfName').value);
              check('dirty profile sources survive focus refresh',
                $('#pfSources').value === '/home/user/Documents\\\\n/home/user/Pictures',
                $('#pfSources').value);
              check('focus stays in profile sources',
                document.activeElement && document.activeElement.id === 'pfSources',
                document.activeElement && document.activeElement.id);
              check('profile text selection survives focus refresh',
                $('#pfSources').selectionStart === 3 && $('#pfSources').selectionEnd === 7,
                $('#pfSources').selectionStart + '-' + $('#pfSources').selectionEnd);
              check('clean sibling field still updates while form is dirty',
                $('#pfDest').value === '/media/user/Disk3', $('#pfDest').value);
              /* Manual refresh must not ask to discard or lose input. */
              $('#refreshBtn').click(); await sleep(400);
              check('manual refresh keeps dirty profile input, no discard prompt',
                $('#pfName') && $('#pfName').value === 'Alpha Edited' &&
                !document.body.textContent.includes('Discard unsaved profile changes?'),
                $('#pfName') && $('#pfName').value);
              /* Dirty state survived the rerenders: leaving still asks. */
              document.querySelector('[data-view="overview"]').click(); await sleep(400);
              check('leaving dirty profile still asks Keep/Discard after rerenders',
                document.body.textContent.includes('Discard unsaved profile changes?'));
              const keep = [...document.querySelectorAll('button')]
                .find(b => b.textContent === 'Keep editing');
              if (keep) keep.click();
              await sleep(250);
              check('Keep editing returns to the dirty form intact',
                $('#pfName') && $('#pfName').value === 'Alpha Edited',
                $('#pfName') && $('#pfName').value);

              /* Scroll position survives an external refresh. */
              $('#content').scrollTop = 300;
              await sleep(100);
              const scrollBefore = $('#content').scrollTop;
              await focusRefresh();
              check('scroll position survives focus refresh',
                scrollBefore > 100 && Math.abs($('#content').scrollTop - scrollBefore) < 5,
                scrollBefore + ' -> ' + $('#content').scrollTop);
              $('#content').scrollTop = 0;

              /* Double navigation stacks only one discard prompt. */
              document.querySelector('[data-view="overview"]').click();
              document.querySelector('[data-view="overview"]').click();
              await sleep(400);
              const keepBtns = [...document.querySelectorAll('button')]
                .filter(b => b.textContent === 'Keep editing');
              check('double navigation shows one discard prompt',
                keepBtns.length === 1, keepBtns.length);
              if (keepBtns[0]) keepBtns[0].click();
              await sleep(250);

              /* Profile save in flight: form renders disabled across a
                 refresh, so interim edits cannot be silently lost when
                 the editor closes; navigation is refused meanwhile. */
              window.__bfTest.setSaveDelay(2600);
              $('#pfSave').click();
              await sleep(300);
              check('profile fields disabled while saving',
                $('#pfName').disabled && $('#pfSave').disabled && $('#pfCancel').disabled);
              $('#refreshBtn').click();
              await sleep(400);
              check('refresh during save keeps form disabled and intact',
                $('#pfName') && $('#pfName').disabled &&
                $('#pfName').value === 'Alpha Edited',
                $('#pfName') && $('#pfName').value);
              document.querySelector('[data-view="overview"]').click();
              await sleep(300);
              check('navigation refused while saving',
                !!$('#pfName') && !document.body.textContent.includes('Discard unsaved profile changes?'));
              await sleep(2600);
              check('editor closes after save completes', !$('#pfName'));
              window.__bfTest.setSaveDelay(0);

              /* Restore preview in flight stays disabled across a
                 refresh (no double-submit), and editing the target
                 afterwards invalidates the stale preview. */
              await nav('snapshots');
              $('#loadSnaps').click(); await sleep(400);
              $('#restoreTarget').value = '/home/user/Restore Here';
              window.__bfTest.setPlanRestoreDelay(1800);
              const callsBefore = window.__bfTest.planRestoreCalls();
              $('#planRestore').click();
              await sleep(300);
              check('restore inputs disabled while previewing',
                $('#planRestore').disabled && $('#restoreTarget').disabled &&
                $('#restoreSnap').disabled);
              $('#refreshBtn').click();
              await sleep(400);
              check('refresh during preview keeps it disabled, target intact',
                $('#planRestore').disabled &&
                $('#restoreTarget').value === '/home/user/Restore Here',
                $('#restoreTarget').value);
              $('#planRestore').click(); // disabled: must not resubmit
              await sleep(2000);
              check('preview submitted exactly once',
                window.__bfTest.planRestoreCalls() === callsBefore + 1,
                window.__bfTest.planRestoreCalls() - callsBefore);
              check('restore preview shown after completion',
                !!$('#runRestore') && !$('#planRestore').disabled);
              window.__bfTest.setPlanRestoreDelay(0);
              const rt = $('#restoreTarget');
              rt.focus();
              rt.value = '/home/user/Restore Elsewhere';
              rt.dispatchEvent(new Event('input', { bubbles: true }));
              await sleep(300);
              check('editing target invalidates stale restore preview',
                !$('#runRestore') &&
                $('#restoreTarget').value === '/home/user/Restore Elsewhere',
                $('#restoreTarget').value);
              check('focus kept after preview invalidation',
                document.activeElement && document.activeElement.id === 'restoreTarget',
                document.activeElement && document.activeElement.id);
            } catch (e) {
              checks.push({ name: 'scenario completed without exception',
                pass: false, detail: String(e && e.stack || e) });
            }
            return checks;
          })()
        \`);
        console.log('RESULT ' + JSON.stringify({ checks, errors }));
        app.exit(0);
        } catch (e) {
          console.log('RESULT ' + JSON.stringify({ checks: [{ name: 'harness ran',
            pass: false, detail: String(e && e.stack || e) }], errors: [] }));
          app.exit(2);
        }
      });
    `);

    const args = ['--no-sandbox', harness, root, preload];
    const cmd = process.env.DISPLAY ? electronBin : 'xvfb-run';
    const cmdArgs = process.env.DISPLAY ? args : ['-a', electronBin, ...args];
    const r = spawnSync(cmd, cmdArgs, { encoding: 'utf8', timeout: 90000 });
    const line = (r.stdout || '').split('\n').find(l => l.startsWith('RESULT '));
    assert.ok(line, `harness produced no result (exit ${r.status}): ` +
      `${r.stdout || ''} ${r.stderr || ''}`.slice(-3000));
    const { checks, errors } = JSON.parse(line.slice('RESULT '.length));
    const failed = checks.filter(c => !c.pass);
    assert.deepEqual(failed, [],
      `failed checks: ${failed.map(c => `${c.name} (${c.detail})`).join('; ')}`);
    assert.ok(checks.length >= 30, `expected >=30 checks, got ${checks.length}`);
    assert.deepEqual(errors, [], `renderer console errors: ${errors.join('; ')}`);
  });
