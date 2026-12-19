// Codex on the server: finding and installing the binary, reading an account
// through a short-lived app-server, device-code sign-in, and mapping what
// Codex answers (limits, models, efforts) into the protocol's shapes.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  CODEX_VERSION,
  CodexInstaller,
  CodexLogins,
  CodexState,
  codexAppServerCommand,
  codexBinary,
  codexEffort,
  codexLimitsFrom,
  codexModelsFrom,
  codexWindowName,
} from './codexServer.js';
import { fakeExits, writeFakeAuth, writeFakeCodex } from './codexFake.test.js';

async function sandbox(fn: (root: string) => Promise<void> | void): Promise<void> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-codex-server-'));
  try {
    await fn(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const until = async (cond: () => boolean, ms = 5000): Promise<void> => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 25));
  }
};

test('limit windows: 300 min is the 5-hour limit, 10080 the weekly one, anything else is named by its length', () => {
  assert.deepEqual(codexWindowName(300), { window: 'five_hour', label: '5 hour limit' });
  assert.deepEqual(codexWindowName(10080), { window: 'weekly', label: 'Weekly limit' });
  assert.equal(codexWindowName(60).window, 'minutes_60');
  assert.equal(codexWindowName(1440).label, '1 day limit');
  const limits = codexLimitsFrom({
    primary: { usedPercent: 42.5, windowDurationMins: 300, resetsAt: 1_800_000_000 },
    secondary: { usedPercent: 130, windowDurationMins: 10080, resetsAt: null },
  });
  assert.deepEqual(limits, [
    { window: 'five_hour', label: '5 hour limit', usedPercent: 42.5, resetsAt: 1_800_000_000_000 },
    { window: 'weekly', label: 'Weekly limit', usedPercent: 100, resetsAt: null },
  ]);
  assert.deepEqual(codexLimitsFrom({ primary: null, secondary: { usedPercent: 'x' } }), []);
  assert.deepEqual(codexLimitsFrom(undefined), []);
});

test('efforts: minimal and none fold into low, ones we have no name for are dropped', () => {
  assert.equal(codexEffort('minimal'), 'low');
  assert.equal(codexEffort('none'), 'low');
  assert.equal(codexEffort('xhigh'), 'xhigh');
  assert.equal(codexEffort('ultra'), null);
  assert.equal(codexEffort(3), null);
  const models = codexModelsFrom([
    { id: 'a', model: 'a', displayName: 'A', hidden: false, isDefault: false, supportedReasoningEfforts: [{ reasoningEffort: 'high' }, { reasoningEffort: 'minimal' }, { reasoningEffort: 'low' }] },
    { id: 'b', model: 'b', displayName: 'B', hidden: false, isDefault: true, supportedReasoningEfforts: [{ reasoningEffort: 'persistent' }, { reasoningEffort: 'max' }] },
    { id: 'h', model: 'h', displayName: 'Hidden', hidden: true, isDefault: false, supportedReasoningEfforts: [] },
  ]);
  assert.deepEqual(models, [
    { value: 'b', displayName: 'B', effortLevels: ['max'] },
    { value: 'a', displayName: 'A', effortLevels: ['low', 'high'] },
  ]);
});

test('codexBinary: the setting first, then PATH, then the copy installCodex made', () =>
  sandbox((root) => {
    const pathDir = path.join(root, 'path');
    const installed = path.join(root, 'home', '.claude-persist', 'codex', 'node_modules', '.bin');
    const home = path.join(root, 'home');
    assert.equal(codexBinary({ PATH: pathDir }, home), null);
    const inst = writeFakeCodex(installed);
    assert.equal(codexBinary({ PATH: pathDir }, home), inst);
    const onPath = writeFakeCodex(pathDir);
    assert.equal(codexBinary({ PATH: pathDir }, home), onPath);
    const chosen = writeFakeCodex(path.join(root, 'chosen'));
    assert.equal(codexBinary({ PATH: pathDir, CLAUDE_PERSIST_CODEX: chosen }, home), chosen);
    assert.equal(codexBinary({ PATH: pathDir, CLAUDE_PERSIST_CODEX: path.join(root, 'missing') }, home), null, 'a setting that points nowhere is not silently ignored');
  }));

test('codexAppServerCommand runs app-server with CODEX_HOME set to the account', () => {
  const cmd = codexAppServerCommand('/h/.codex-accounts/work', '/bin/codex', '/h', { PATH: '/bin' });
  assert.deepEqual(cmd, { command: '/bin/codex', args: ['app-server'], env: { PATH: '/bin', CODEX_HOME: '/h/.codex-accounts/work' } });
  assert.equal(codexAppServerCommand(null, '/bin/codex', '/h', {})?.env.CODEX_HOME, '/h/.codex');
  assert.equal(codexAppServerCommand(null, null), null, 'not installed: nothing to run');
});

test('CodexState reads each account with its own app-server, and stops it after', () =>
  sandbox(async (root) => {
    const bin = writeFakeCodex(path.join(root, 'bin'));
    const def = path.join(root, '.codex');
    const work = path.join(root, '.codex-accounts', 'work');
    writeFakeAuth(def, 'me@example.com');
    fs.mkdirSync(work, { recursive: true });
    fs.writeFileSync(
      path.join(def, 'fake.json'),
      JSON.stringify({ planType: 'pro', rateLimits: { primary: { usedPercent: 55, windowDurationMins: 300, resetsAt: 2_000_000_000 }, secondary: null, planType: 'pro' } }),
    );
    let t = 1000;
    const state = new CodexState(() => bin, (d) => d ?? def, undefined, () => t);
    const a = await state.readFor(null);
    assert.equal(a.signedIn, true);
    assert.equal(a.email, 'me@example.com');
    assert.equal(a.plan, 'pro');
    assert.deepEqual(a.limits, [{ window: 'five_hour', label: '5 hour limit', usedPercent: 55, resetsAt: 2_000_000_000_000 }]);
    const w = await state.readFor(work);
    assert.equal(w.signedIn, false, 'a home with no login is signed out');
    assert.equal(w.installed, true);
    assert.equal(state.available, true);
    await until(() => fakeExits(def) === 1 && fakeExits(work) === 1);
    // Believed for a while; asked again only when forced or stale.
    await state.readFor(null);
    assert.equal(fakeExits(def), 1);
    const [x, y] = await Promise.all([state.readFor(null, true), state.readFor(null, true)]);
    assert.equal(x, y, 'two reads at once share one process');
    await until(() => fakeExits(def) === 2);
    const none = new CodexState(() => null, (d) => d ?? def);
    assert.equal((await none.readFor(null)).installed, false);
  }));

test('CodexState lists models through model/list, without a login', () =>
  sandbox(async (root) => {
    const bin = writeFakeCodex(path.join(root, 'bin'));
    const home = path.join(root, '.codex');
    const state = new CodexState(() => bin, () => home);
    const models = await state.listModels();
    assert.deepEqual(models.map((m) => m.value), ['gpt-big', 'gpt-mini']);
    assert.deepEqual(models[1].effortLevels, ['low', 'high']);
    assert.deepEqual(state.cachedModels, models);
    await assert.rejects(new CodexState(() => null).listModels(), /not installed/);
  }));

test('CodexLogins: device code shown, login completes into that CODEX_HOME only, and the process ends', () =>
  sandbox(async (root) => {
    const bin = writeFakeCodex(path.join(root, 'bin'));
    const dirs = { codexDir: path.join(root, '.codex'), accountsDir: path.join(root, '.codex-accounts') };
    const done: Array<{ name: string; configDir: string | null; success: boolean }> = [];
    const logins = new CodexLogins(() => bin, dirs, (r) => done.push(r));
    await assert.rejects(logins.start('Bad Name'), /lowercase/);
    const login = await logins.start('work');
    assert.equal(login.url, 'https://auth.openai.com/codex/device');
    assert.equal(login.userCode, 'ABCD-1234');
    assert.ok(login.loginId);
    const work = path.join(dirs.accountsDir, 'work');
    await until(() => done.length === 1);
    assert.deepEqual(done[0], { name: 'work', configDir: work, success: true, error: null });
    assert.ok(fs.existsSync(path.join(work, 'auth.json')));
    assert.equal(fs.existsSync(path.join(dirs.codexDir, 'auth.json')), false, 'the default account is untouched');
    await until(() => fakeExits(work) === 1);
    assert.equal(logins.inProgress, 0);
    await assert.rejects(new CodexLogins(() => null, dirs, () => undefined).start(), /not installed/);
  }));

test('CodexLogins: a cancelled sign-in ends its process and reports failure', () =>
  sandbox(async (root) => {
    const bin = writeFakeCodex(path.join(root, 'bin'));
    const dirs = { codexDir: path.join(root, '.codex'), accountsDir: path.join(root, '.codex-accounts') };
    fs.mkdirSync(dirs.codexDir, { recursive: true });
    fs.writeFileSync(path.join(dirs.codexDir, 'fake-login-hold'), '');
    const done: Array<{ success: boolean; configDir: string | null }> = [];
    const logins = new CodexLogins(() => bin, dirs, (r) => done.push(r));
    const login = await logins.start();
    assert.equal(logins.inProgress, 1);
    logins.cancel(login.loginId);
    assert.equal(done.length, 1);
    assert.equal(done[0].success, false);
    assert.equal(done[0].configDir, null);
    await until(() => fakeExits(dirs.codexDir) === 1);
    assert.match(fs.readFileSync(path.join(dirs.codexDir, 'fake-calls.log'), 'utf8'), /account\/login\/cancel/);
    assert.equal(fs.existsSync(path.join(dirs.codexDir, 'auth.json')), false);
  }));

test('CodexInstaller installs the pinned release once, however many ask', () =>
  sandbox(async (root) => {
    let installed: string | null = null;
    const calls: string[] = [];
    const installer = new CodexInstaller(
      () => installed,
      path.join(root, 'codex'),
      async (prefix, spec) => {
        calls.push(`${prefix} ${spec}`);
        await new Promise((r) => setTimeout(r, 20));
        installed = path.join(prefix, 'node_modules', '.bin', 'codex');
      },
    );
    await Promise.all([installer.ensure(), installer.ensure()]);
    assert.deepEqual(calls, [`${path.join(root, 'codex')} @openai/codex@${CODEX_VERSION}`]);
    await installer.ensure();
    assert.equal(calls.length, 1, 'already there: nothing to do');
    const broken = new CodexInstaller(() => null, path.join(root, 'x'), async () => undefined);
    await assert.rejects(broken.ensure(), /not where it should be/);
  }));
