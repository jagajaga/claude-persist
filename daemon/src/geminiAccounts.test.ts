// Tests for Gemini multi-account discovery, config sharing, quota-aware rotation, and per-account CLI state/logins.

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import type { GeminiAccountInfo, GeminiQuota } from '@claude-persist/shared';
import { GeminiLogins, GeminiState, agyAcpCommand, runAgy } from './gemini.js';
import { SWITCH_COOLDOWN_MS } from './rotation.js';
import {
  GeminiAccountsStore,
  GeminiRotation,
  geminiAccountEmail,
  geminiAccountIdentity,
  hasGeminiCredentials,
  scanGeminiAccounts,
  shareGeminiConfig,
} from './geminiAccounts.js';

function withTempSandbox(fn: (root: string) => Promise<void> | void): Promise<void> | void {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-gemini-accounts-'));
  let syncDone = true;
  try {
    const res = fn(root);
    if (res && typeof (res as Promise<void>).then === 'function') {
      syncDone = false;
      return (res as Promise<void>).finally(() => fs.rmSync(root, { recursive: true, force: true }));
    }
  } finally {
    if (syncDone) fs.rmSync(root, { recursive: true, force: true });
  }
}

function writeGeminiCreds(
  dir: string,
  opts: { tokenEmail?: string; activeGoogleEmail?: string; token?: Record<string, unknown> } = {},
): void {
  const agyDir = path.join(dir, 'antigravity-cli');
  fs.mkdirSync(agyDir, { recursive: true });
  const tok: Record<string, unknown> = { access_token: 'tok', ...(opts.token ?? {}) };
  if (opts.tokenEmail) tok.id_token_email = opts.tokenEmail;
  fs.writeFileSync(path.join(agyDir, 'antigravity-oauth-token'), JSON.stringify(tok));
  if (opts.activeGoogleEmail) {
    fs.writeFileSync(path.join(dir, 'google_accounts.json'), JSON.stringify({ active: opts.activeGoogleEmail }));
  }
}

function fakeLoginChild(url: string, successText = 'Logged in as work@example.com\n'): ChildProcessWithoutNullStreams & {
  received: string[];
} {
  const child = new EventEmitter() as ChildProcessWithoutNullStreams & { received: string[] };
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const stdin = new PassThrough();
  child.received = [];
  stdin.on('data', (chunk) => {
    child.received.push(chunk.toString('utf8'));
    queueMicrotask(() => {
      stdout.write(successText);
      child.emit('exit', 0, null);
    });
  });
  Object.assign(child, { stdout, stderr, stdin, kill: () => { child.emit('exit', null, 'SIGTERM'); return true; } });
  queueMicrotask(() => stdout.write(`Open this link in browser:\n${url}\nEnter code: `));
  return child;
}

test('geminiAccountEmail and geminiAccountIdentity read google_accounts.json or token fallback', () => {
  withTempSandbox((root) => {
    const def = path.join(root, '.gemini');
    const named = path.join(root, '.gemini-accounts', 'work');
    fs.mkdirSync(def, { recursive: true });

    assert.equal(geminiAccountEmail(null, def), null);
    assert.equal(hasGeminiCredentials(named), false);

    // Token email only (before google_accounts.json is written)
    writeGeminiCreds(named, { tokenEmail: 'Work.User@Example.com' });
    assert.equal(hasGeminiCredentials(named), true);
    assert.equal(geminiAccountEmail(named, def), 'Work.User@Example.com');
    assert.equal(geminiAccountIdentity(named, def), 'work.user@example.com');

    // google_accounts.json takes precedence when present
    writeGeminiCreds(def, { tokenEmail: 'old@example.com', activeGoogleEmail: 'Primary@Example.com' });
    assert.equal(geminiAccountEmail(null, def), 'Primary@Example.com');
    assert.equal(geminiAccountIdentity(null, def), 'primary@example.com');
  });
});

test('scanGeminiAccounts lists signed-in named accounts and drops duplicate default twin', () => {
  withTempSandbox((root) => {
    const def = path.join(root, '.gemini');
    const accountsDir = path.join(root, '.gemini-accounts');
    fs.mkdirSync(path.join(accountsDir, 'empty-half-created'), { recursive: true });

    // Unsigned default is still discoverable so first-time users can sign in
    let list = scanGeminiAccounts(def, accountsDir, (d) => geminiAccountIdentity(d, def));
    assert.deepEqual(list, [{ name: 'default', configDir: null }]);

    // Add two distinct signed-in accounts
    writeGeminiCreds(def, { activeGoogleEmail: 'alice@example.com' });
    writeGeminiCreds(path.join(accountsDir, 'bob'), { activeGoogleEmail: 'bob@example.com' });
    list = scanGeminiAccounts(def, accountsDir, (d) => geminiAccountIdentity(d, def));
    assert.deepEqual(list, [
      { name: 'default', configDir: null },
      { name: 'bob', configDir: path.join(accountsDir, 'bob') },
    ]);

    // If a named copy holds the same Google email as default, collapse default
    writeGeminiCreds(path.join(accountsDir, 'alice'), { activeGoogleEmail: 'ALICE@example.com' });
    list = scanGeminiAccounts(def, accountsDir, (d) => geminiAccountIdentity(d, def));
    assert.deepEqual(list, [
      { name: 'alice', configDir: path.join(accountsDir, 'alice') },
      { name: 'bob', configDir: path.join(accountsDir, 'bob') },
    ]);
  });
});

test('GeminiAccountsStore persists active choice and resolves concrete dirs', () => {
  withTempSandbox((root) => {
    const geminiDir = path.join(root, '.gemini');
    const accountsDir = path.join(root, '.gemini-accounts');
    const stateDir = path.join(root, '.claude-persist');
    writeGeminiCreds(geminiDir, { activeGoogleEmail: 'one@example.com' });
    const workDir = path.join(accountsDir, 'work');
    writeGeminiCreds(workDir, { activeGoogleEmail: 'two@example.com' });

    const store = new GeminiAccountsStore({ geminiDir, accountsDir, stateDir });
    assert.equal(store.active, null);
    assert.equal(store.activeConcreteDir(), geminiDir);
    assert.equal(store.activeName, 'default');
    assert.equal(store.dirForName('default'), geminiDir);
    assert.equal(store.dirForName('work'), workDir);

    const updated = store.setActive(workDir);
    assert.equal(updated.find((a) => a.name === 'work')?.active, true);
    assert.equal(updated.find((a) => a.name === 'default')?.active, false);
    assert.equal(store.activeConcreteDir(), workDir);

    // Reload from disk in a fresh instance
    const reloaded = new GeminiAccountsStore({ geminiDir, accountsDir, stateDir });
    assert.equal(reloaded.active, workDir);
    assert.equal(reloaded.activeName, 'work');
    assert.deepEqual(reloaded.allConcreteDirs(), [geminiDir, workDir]);

    // The chosen account's folder is deleted: back to the default, not a dead --gemini-dir
    fs.rmSync(workDir, { recursive: true, force: true });
    const afterRemoval = new GeminiAccountsStore({ geminiDir, accountsDir, stateDir });
    assert.equal(afterRemoval.active, null);
    assert.equal(afterRemoval.activeName, 'default');
  });
});

test('shareGeminiConfig symlinks config and shared antigravity-cli dirs while keeping credentials isolated', () => {
  withTempSandbox((root) => {
    const geminiDir = path.join(root, '.gemini');
    const accountsDir = path.join(root, '.gemini-accounts');
    const workDir = path.join(accountsDir, 'work');
    const altDir = path.join(accountsDir, 'alt');

    fs.mkdirSync(path.join(geminiDir, 'config', 'skills'), { recursive: true });
    fs.writeFileSync(path.join(geminiDir, 'config', 'mcp.json'), '{"mcpServers":{}}');
    fs.mkdirSync(path.join(geminiDir, 'antigravity-cli', 'conversations'), { recursive: true });
    fs.mkdirSync(path.join(geminiDir, 'antigravity-cli', 'cache'), { recursive: true });
    writeGeminiCreds(geminiDir, { activeGoogleEmail: 'default@example.com' });
    writeGeminiCreds(workDir, { activeGoogleEmail: 'work@example.com' });

    // Non-symlink user customization inside alt/config must not be overwritten
    fs.mkdirSync(path.join(altDir, 'config'), { recursive: true });
    fs.writeFileSync(path.join(altDir, 'config', 'custom.txt'), 'keep');
    // Dangling symlink in alt/antigravity-cli/conversations should be repaired
    fs.mkdirSync(path.join(altDir, 'antigravity-cli'), { recursive: true });
    fs.symlinkSync('/nonexistent/target', path.join(altDir, 'antigravity-cli', 'conversations'));

    const logs: string[] = [];
    shareGeminiConfig(geminiDir, accountsDir, (m) => logs.push(m));

    assert.equal(fs.lstatSync(path.join(workDir, 'config')).isSymbolicLink(), true);
    assert.equal(fs.realpathSync(path.join(workDir, 'config')), fs.realpathSync(path.join(geminiDir, 'config')));
    assert.equal(fs.lstatSync(path.join(workDir, 'antigravity-cli', 'conversations')).isSymbolicLink(), true);
    // Credentials and cache stay per-account, never symlinked
    assert.equal(fs.lstatSync(path.join(workDir, 'antigravity-cli', 'antigravity-oauth-token')).isSymbolicLink(), false);
    assert.equal(fs.existsSync(path.join(workDir, 'antigravity-cli', 'cache')), false);
    // Custom non-symlink config preserved; dangling conversations link repaired
    assert.equal(fs.lstatSync(path.join(altDir, 'config')).isSymbolicLink(), false);
    assert.equal(fs.readFileSync(path.join(altDir, 'config', 'custom.txt'), 'utf8'), 'keep');
    assert.equal(
      fs.realpathSync(path.join(altDir, 'antigravity-cli', 'conversations')),
      fs.realpathSync(path.join(geminiDir, 'antigravity-cli', 'conversations')),
    );
    assert.ok(logs.length > 0);
  });
});

test('GeminiRotation isolates buckets, skips exhausted accounts, finds earliest reset, and recovers on fresh usage', () => {
  const start = 1_000_000;
  let now = start;
  let defaultAccount: string | null = null;
  const own = new Map<string, string | null>();
  const moves: Array<{ id: string; to: string | null; reason: string }> = [];

  const q = (group: string, window: string, remaining: number, resetsAt: number | null = null): GeminiQuota => ({
    group,
    window,
    remaining,
    resetsAt,
  });

  let accounts: GeminiAccountInfo[] = [
    {
      name: 'default',
      configDir: null,
      active: true,
      signedIn: true,
      email: 'one@example.com',
      lastUsage: {
        at: now,
        quotas: [
          q('Gemini Models', 'Weekly Limit', 0, now + 3_600_000),
          q('Claude and GPT models', 'Weekly Limit', 90, now + 3_600_000),
        ],
      },
    },
    {
      name: 'work',
      configDir: '/g/work',
      active: false,
      signedIn: true,
      email: 'two@example.com',
      lastUsage: {
        at: now,
        quotas: [
          q('Gemini Models', 'Weekly Limit', 0, now + 1_200_000),
          q('Claude and GPT models', 'Weekly Limit', 50, now + 3_600_000),
        ],
      },
    },
    {
      name: 'spare',
      configDir: '/g/spare',
      active: false,
      signedIn: true,
      email: 'three@example.com',
      lastUsage: {
        at: now,
        quotas: [
          q('Gemini Models', 'Weekly Limit', 80, now + 3_600_000),
          q('Claude and GPT models', 'Weekly Limit', 0, now + 7_200_000),
        ],
      },
    },
  ];

  const rot = new GeminiRotation({
    accounts: () => accounts,
    defaultAccount: () => defaultAccount,
    ownAccount: (id) => own.get(id),
    setOwnAccount: (id, configDir, _name, reason) => {
      own.set(id, configDir);
      moves.push({ id, to: configDir, reason });
    },
    identityOf: (a) => a.email ?? a.name,
    switchOnLimit: () => true,
    settleMs: 5_000,
    now: () => now,
  });

  // Session s1 hits Gemini model quota on default: skips exhausted 'work' and picks 'spare'
  const r1 = rot.limited('s1', now + 3_600_000, 'gemini-2.5-pro');
  assert.equal(r1.why, 'switched');
  assert.equal(r1.switchedTo, 'spare');
  assert.equal(rot.of('s1'), '/g/spare');

  // Session s2 uses Claude-via-Google on default: 'work' still has 50% in Claude bucket even though Gemini bucket is 0%!
  const r2 = rot.limited('s2', now + 3_600_000, 'claude-opus-4-5');
  assert.equal(r2.why, 'switched');
  assert.equal(r2.switchedTo, 'work');
  assert.equal(rot.of('s2'), '/g/work');

  // Let the moves settle (one move per chat per cooldown), then exhaust 'spare' Gemini bucket too; all Gemini accounts are limited -> wait for earliest reset ('work' at +1_200_000)
  now += SWITCH_COOLDOWN_MS + 1;
  accounts[2].lastUsage = { at: now, quotas: [q('Gemini Models', 'Weekly Limit', 0, now + 2_400_000)] };
  const r3 = rot.limited('s1', now + 2_400_000, 'gemini-2.5-pro');
  assert.equal(r3.why, 'all-limited');
  assert.equal(r3.switchedTo, null);
  assert.equal(r3.retryAt, start + 1_200_000);

  // Fresh reading shows 'work' has Gemini room again -> clears limited mark, beforeRetry moves s1 to 'work'
  now += 60_000;
  accounts[1].lastUsage = { at: now, quotas: [q('Gemini Models', 'Weekly Limit', 40, now + 3_600_000)] };
  rot.noteFreshUsage('two@example.com', accounts[1].lastUsage.quotas, now);
  const recovered = rot.beforeRetry('s1', 'gemini-2.5-pro');
  assert.equal(recovered, 'work');
  assert.equal(rot.of('s1'), '/g/work');

  // Auth failure with every other account out of Gemini quota: nowhere to go
  assert.deepEqual(rot.loginFailed('s1', 'gemini-2.5-pro'), { retryAt: 0, switchedTo: null });
  assert.equal(rot.unusable.has('two@example.com'), true);
  rot.clearAccountFailure('two@example.com');

  // Once the other limits have ended, an auth failure moves the chat to another signed-in account
  now = start + 8_000_000;
  const authSwitch = rot.loginFailed('s1', 'gemini-2.5-pro');
  assert.ok(authSwitch.switchedTo && authSwitch.switchedTo !== 'work');
  assert.notEqual(rot.of('s1'), '/g/work');
  assert.equal(rot.unusable.has('two@example.com'), true);
  rot.clearAccountFailure('two@example.com');
  assert.equal(rot.unusable.has('two@example.com'), false);
  assert.ok(moves.length >= 3);
});

test('agyAcpCommand and GeminiState keep default and named account invocations separate', async () => {
  const calls: Array<{ args: string[]; configDir?: string | null }> = [];
  const fakeUsage = (pct: number) =>
    `Gemini Models\tWeekly Limit Remaining\t${pct}%\t2026-12-17T00:00:00.000Z\n`;

  const state = new GeminiState(
    () => '/usr/local/bin/agy',
    () => async (args, opts) => {
      calls.push({ args, configDir: opts?.configDir });
      if (args[0] === 'usage') {
        const pct = opts?.configDir ? 42 : 95;
        return { ok: true, stdout: fakeUsage(pct) };
      }
      if (args[0] === 'models') {
        return { ok: true, stdout: 'gemini-2.5-pro\tGemini 2.5 Pro\n' };
      }
      return { ok: false, stdout: '' };
    },
    (dir) => (dir ? 'work@example.com' : 'default@example.com'),
    () => 123_456,
  );

  // Default account calls agy without wrapper configDir; named account passes configDir
  const def = await state.readFor(null);
  const work = await state.readFor('/g/work');
  const models = await state.listModels('/g/work');

  assert.equal(def.signedIn, true);
  assert.equal(def.quotas[0].remaining, 95);
  assert.equal(def.email, 'default@example.com');
  assert.equal(work.quotas[0].remaining, 42);
  assert.equal(work.email, 'work@example.com');
  assert.equal(state.cachedFor(null)?.quotas[0].remaining, 95);
  assert.equal(state.cachedFor('/g/work')?.quotas[0].remaining, 42);
  assert.equal(models[0]?.value, 'gemini-2.5-pro');
  assert.deepEqual(calls, [
    { args: ['usage'], configDir: undefined },
    { args: ['usage'], configDir: '/g/work' },
    { args: ['models'], configDir: '/g/work' },
  ]);

  // agyAcpCommand only adds --gemini-dir for named accounts
  assert.deepEqual(agyAcpCommand(null, '/bin/agy'), { cmd: '/bin/agy', args: ['acp'] });
  assert.deepEqual(agyAcpCommand('/g/work', '/bin/agy'), { cmd: '/bin/agy', args: ['acp', '--gemini-dir', '/g/work'] });
  assert.equal(agyAcpCommand('/g/work', null), null);
});

test('GeminiLogins validates names, isolates --gemini-dir, shares config, and completes OAuth', async () => {
  await withTempSandbox(async (root) => {
    const geminiDir = path.join(root, '.gemini');
    const accountsDir = path.join(root, '.gemini-accounts');
    fs.mkdirSync(path.join(geminiDir, 'config'), { recursive: true });

    const spawned: Array<{ bin: string; configDir: string | null }> = [];
    let lastChild: ReturnType<typeof fakeLoginChild> | null = null;
    const logins = new GeminiLogins(
      () => '/fake/agy',
      () => undefined,
      (bin, configDir) => {
        spawned.push({ bin, configDir });
        lastChild = fakeLoginChild('https://accounts.google.com/o/oauth2/auth?x=1');
        return lastChild;
      },
      { geminiDir, accountsDir },
    );

    await assert.rejects(() => logins.start('Bad Name!'), /lowercase letters, digits and hyphens/);

    const started = await logins.start('work');
    assert.match(started.url, /^https:\/\/accounts\.google\.com/);
    const workDir = path.join(accountsDir, 'work');
    assert.deepEqual(spawned, [{ bin: '/fake/agy', configDir: workDir }]);
    // Config symlinked automatically before user finishes OAuth
    assert.equal(fs.lstatSync(path.join(workDir, 'config')).isSymbolicLink(), true);

    const finished = await logins.finish(started.loginId, 'oauth-code-123');
    assert.deepEqual(finished, { name: 'work', configDir: workDir });
    assert.deepEqual(lastChild!.received, ['oauth-code-123\n']);

    // Default login spawns with configDir: null
    const defStarted = await logins.start();
    const defFinished = await logins.finish(defStarted.loginId, 'code-def');
    assert.deepEqual(defFinished, { name: 'default', configDir: null });
    assert.equal(spawned[1].configDir, null);
  });
});

test('runAgy uses ephemeral HOME with .gemini symlink when configDir is provided and cleans up', async () => {
  await withTempSandbox(async (root) => {
    const accountDir = path.join(root, 'account');
    fs.mkdirSync(accountDir, { recursive: true });
    const bin = path.join(root, 'fake-agy.sh');
    fs.writeFileSync(
      bin,
      '#!/bin/sh\necho "HOME=$HOME"\necho "TARGET=$(readlink "$HOME/.gemini")"\n',
      { mode: 0o755 },
    );

    const runner = runAgy(bin);
    const named = await runner([], { configDir: accountDir });
    assert.equal(named.ok, true);
    const homeMatch = /^HOME=(.+)$/m.exec(named.stdout);
    const targetMatch = /^TARGET=(.+)$/m.exec(named.stdout);
    assert.ok(homeMatch?.[1]);
    assert.notEqual(homeMatch[1], os.homedir());
    assert.equal(targetMatch?.[1], accountDir);
    // Ephemeral wrapper dir was removed after execution
    assert.equal(fs.existsSync(homeMatch[1]), false);

    // Without configDir, HOME is left untouched
    const def = await runner([]);
    assert.equal(def.ok, true);
    assert.match(def.stdout, new RegExp(`^HOME=${os.homedir().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'm'));
  });
});
