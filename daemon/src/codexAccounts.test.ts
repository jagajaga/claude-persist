// Codex accounts: discovery, who each is signed in as, the active choice,
// limit- and reserve-aware rotation, and per-chat accounts.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { CodexAccountInfo, CodexLimit } from '@claude-persist/shared';
import {
  CodexAccountsStore,
  CodexRotation,
  codexAccountIdentity,
  codexAuthClaims,
  codexLimitBack,
  codexSpentUntil,
  hasCodexCredentials,
  scanCodexAccounts,
} from './codexAccounts.js';
import { SWITCH_COOLDOWN_MS, accountKey } from './rotation.js';
import { writeFakeAuth } from './codexFake.test.js';

function sandbox(fn: (root: string) => void): void {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-codex-accounts-'));
  try {
    fn(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test('auth.json says who is signed in, from the id_token claims; garbage is nobody', () =>
  sandbox((root) => {
    const home = path.join(root, '.codex');
    assert.equal(hasCodexCredentials(home), false);
    writeFakeAuth(home, 'Me@Example.com', 'ws-1');
    assert.equal(hasCodexCredentials(home), true);
    assert.deepEqual(codexAuthClaims(home), { email: 'Me@Example.com', accountId: 'ws-1', plan: 'plus' });
    assert.equal(codexAccountIdentity(home), 'me@example.com#ws-1');
    fs.writeFileSync(path.join(home, 'auth.json'), '{"tokens":{"id_token":"not.a-jwt.at-all"}}');
    assert.deepEqual(codexAuthClaims(home), { email: null, accountId: null, plan: null });
    assert.equal(codexAccountIdentity(home, { email: 'Known@x.io' }), 'known@x.io', 'falls back to what Codex said');
    fs.writeFileSync(path.join(home, 'auth.json'), '{');
    assert.equal(codexAccountIdentity(home), null);
  }));

test('scanCodexAccounts: the default plus each signed-in named home; a default twin is dropped', () =>
  sandbox((root) => {
    const def = path.join(root, '.codex');
    const accounts = path.join(root, '.codex-accounts');
    writeFakeAuth(path.join(accounts, 'work'), 'work@x.io');
    fs.mkdirSync(path.join(accounts, 'pending'), { recursive: true });
    fs.mkdirSync(path.join(accounts, 'Not Valid'), { recursive: true });
    writeFakeAuth(path.join(accounts, 'Not Valid'), 'z@x.io');
    assert.deepEqual(
      scanCodexAccounts(accounts).map((a) => a.name),
      ['default', 'work'],
      'a home mid sign-in (no login yet) is not an account, and only valid names count',
    );
    // A login Codex keeps outside auth.json is found by asking.
    const known = (d: string | null) => (d && d.endsWith('pending') ? { signedIn: true } : null);
    assert.deepEqual(scanCodexAccounts(accounts, undefined, known).map((a) => a.name), ['default', 'pending', 'work']);
    writeFakeAuth(def, 'work@x.io');
    const identity = (d: string | null) => codexAccountIdentity(d ?? def);
    assert.deepEqual(scanCodexAccounts(accounts, identity).map((a) => a.name), ['work'], 'same login twice is one account');
  }));

test('CodexAccountsStore keeps the active choice, and falls back to the default when its home is gone', () =>
  sandbox((root) => {
    const opts = { codexDir: path.join(root, '.codex'), accountsDir: path.join(root, '.codex-accounts'), stateDir: path.join(root, 'state') };
    writeFakeAuth(opts.codexDir, 'me@x.io');
    const work = path.join(opts.accountsDir, 'work');
    writeFakeAuth(work, 'work@x.io', 'ws-2');
    const store = new CodexAccountsStore(opts);
    assert.equal(store.active, null);
    const listed = store.setActive(work);
    assert.deepEqual(
      listed.map((a) => [a.name, a.active, a.signedIn, a.email]),
      [
        ['default', false, true, 'me@x.io'],
        ['work', true, true, 'work@x.io'],
      ],
    );
    assert.equal(new CodexAccountsStore(opts).active, work, 'kept across restarts');
    assert.equal(store.homeOf(null), opts.codexDir);
    assert.equal(store.homeOf(work), work);
    fs.rmSync(work, { recursive: true });
    assert.equal(store.active, null, 'a deleted account is no account to start chats on');
    // What a reading said wins over the file: an expired login reads as signed out.
    const told = new CodexAccountsStore({ ...opts, known: () => ({ signedIn: false, plan: 'pro' }) });
    assert.deepEqual(told.list().map((a) => [a.signedIn, a.plan]), [[false, 'pro']]);
  }));

const L = (usedPercent: number, resetsAt: number | null, window = 'five_hour'): CodexLimit => ({ window, label: window, usedPercent, resetsAt });

test('spent until: at 100%, or at 100 minus the reserve; the later reset of several; old readings never count', () => {
  const now = 1000;
  assert.equal(codexSpentUntil([L(99, 5000)], now), null);
  assert.equal(codexSpentUntil([L(100, 5000)], now), 5000);
  assert.equal(codexSpentUntil([L(69, 5000)], now, 30), null);
  assert.equal(codexSpentUntil([L(70, 5000)], now, 30), 5000, 'reserve 30 stops at 70% used');
  assert.equal(codexSpentUntil([L(80, 5000), L(75, 9000, 'weekly')], now, 30), 9000);
  assert.equal(codexSpentUntil([L(100, 500)], now), null, 'a window that has since reset');
  assert.equal(codexSpentUntil([L(100, null)], now, 0, 60), now + 60, 'no reset time: wait a while');
  assert.equal(codexSpentUntil([], now), null);
  assert.equal(codexLimitBack([L(100, 5000), L(100, 7000, 'weekly'), L(50, 9000)], now), 7000);
  assert.equal(codexLimitBack([L(99, 5000)], now), null);
});

/** A small world: accounts, chats, and a clock. */
function world(accounts: Array<Partial<CodexAccountInfo> & { name: string; configDir: string | null }>, opts: { switchOnLimit?: boolean } = {}) {
  let t = 1_000_000;
  const list: CodexAccountInfo[] = accounts.map((a) => ({ active: false, signedIn: true, ...a }));
  let def: string | null = list[0].configDir;
  const own = new Map<string, string | null>();
  const moves: string[] = [];
  const rotation = new CodexRotation({
    accounts: () => list.map((a) => ({ ...a, active: accountKey(a.configDir) === accountKey(def) })),
    defaultAccount: () => def,
    ownAccount: (id) => (own.has(id) ? own.get(id) : undefined),
    setOwnAccount(id, dir, name, reason) {
      own.set(id, dir);
      moves.push(`${id}->${name} (${reason})`);
    },
    setDefault(dir, name, reason) {
      def = dir;
      moves.push(`default->${name} (${reason})`);
    },
    chatsOwning: (dir) => [...own].filter(([, d]) => accountKey(d) === accountKey(dir)).map(([id]) => id),
    identityOf: (a) => a.email ?? accountKey(a.configDir),
    switchOnLimit: () => opts.switchOnLimit ?? true,
    settleMs: 5000,
    now: () => t,
  });
  return {
    rotation,
    list,
    moves,
    own,
    get def() {
      return def;
    },
    tick(ms: number) {
      t += ms;
    },
    get now() {
      return t;
    },
  };
}

test('a limit moves only the chat that met it, skipping an account whose last reading is spent', () => {
  const w = world([
    { name: 'default', configDir: null, email: 'a' },
    { name: 'b', configDir: '/b', email: 'b' },
    { name: 'c', configDir: '/c', email: 'c' },
  ]);
  w.list[1].lastUsage = { limits: [L(100, w.now + 3_600_000)], at: w.now };
  const plan = w.rotation.limited('chat1', w.now + 7_200_000);
  assert.equal(plan.switchedTo, 'c', 'b is known spent, so c');
  assert.equal(w.rotation.of('chat1'), '/c');
  assert.equal(w.rotation.of('chat2'), null, 'the other chat stays on the default');
  assert.equal(w.def, null);
});

test('every account spent: wait for the earliest reset, then the retry goes to the account that came back', () => {
  const w = world([
    { name: 'default', configDir: null, email: 'a' },
    { name: 'b', configDir: '/b', email: 'b' },
  ]);
  w.list[1].lastUsage = { limits: [L(100, w.now + 600_000)], at: w.now };
  const plan = w.rotation.limited('chat1', w.now + 3_600_000);
  assert.equal(plan.switchedTo, null);
  assert.equal(plan.why, 'all-limited');
  assert.equal(plan.retryAt, w.now + 600_000, 'b resets first');
  w.tick(600_001);
  assert.equal(w.rotation.beforeRetry('chat1'), 'b');
  assert.equal(w.rotation.of('chat1'), '/b');
});

test('a lone account waits for its own reset, and nothing moves with rotation off', () => {
  const lone = world([{ name: 'default', configDir: null }]);
  assert.deepEqual(lone.rotation.limited('c', lone.now + 99), { retryAt: lone.now + 99, switchedTo: null, why: 'single-account' });
  const off = world(
    [
      { name: 'default', configDir: null, email: 'a' },
      { name: 'b', configDir: '/b', email: 'b' },
    ],
    { switchOnLimit: false },
  );
  assert.equal(off.rotation.limited('c', off.now + 99).why, 'disabled');
  assert.equal(off.rotation.of('c'), null);
});

test('a dead login moves the chat to one that works, and signing in again clears it', () => {
  const w = world([
    { name: 'default', configDir: null, email: 'a' },
    { name: 'b', configDir: '/b', email: 'b' },
  ]);
  const moved = w.rotation.loginFailed('chat1');
  assert.equal(moved.switchedTo, 'b');
  assert.ok(w.rotation.state.unusable.has('a'));
  w.rotation.clearAccountFailure('a');
  assert.equal(w.rotation.state.unusable.has('a'), false);
});

test('a fresher reading with room lifts a limit; an older one does not', () => {
  const w = world([
    { name: 'default', configDir: null, email: 'a' },
    { name: 'b', configDir: '/b', email: 'b' },
  ]);
  w.rotation.limited('chat1', w.now + 3_600_000);
  assert.ok(w.rotation.state.limited.has('a'));
  w.rotation.noteFreshUsage('a', [L(10, w.now + 1000)], w.now - 1);
  assert.ok(w.rotation.state.limited.has('a'), 'a reading from before the refusal says nothing');
  w.tick(SWITCH_COOLDOWN_MS);
  w.rotation.noteFreshUsage('a', [L(80, w.now + 1000)], w.now, 30);
  assert.ok(w.rotation.state.limited.has('a'), 'room, but not past its reserve');
  w.rotation.noteFreshUsage('a', [L(10, w.now + 1000)], w.now);
  assert.equal(w.rotation.state.limited.has('a'), false);
});

test('reserve: past 100 minus X its chats and the default move; lowering it lifts the mark; nowhere to go, they stay', () => {
  const w = world([
    { name: 'default', configDir: null, email: 'a', reservePercent: 30 },
    { name: 'b', configDir: '/b', email: 'b' },
  ]);
  w.own.set('mine', null);
  w.list[0].lastUsage = { limits: [L(69, w.now + 3_600_000)], at: w.now };
  assert.deepEqual(w.rotation.keepReserve(null), { until: null, movedTo: null }, 'within its share');
  w.list[0].lastUsage = { limits: [L(72, w.now + 3_600_000)], at: w.now };
  const kept = w.rotation.keepReserve(null);
  assert.equal(kept.until, w.now + 3_600_000);
  assert.equal(kept.movedTo, 'b');
  assert.equal(w.def, '/b', 'the default moved, taking the chats that follow it');
  assert.equal(w.rotation.of('mine'), '/b', 'a chat with this account as its own moved too');
  assert.ok(w.moves.some((m) => m.includes('30% kept in reserve on default')));
  // The reserve is lowered: the mark it set goes, and the account has room again.
  w.list[0].reservePercent = 20;
  assert.equal(w.rotation.keepReserve(null).until, null);
  assert.equal(w.rotation.state.limited.has('a'), false);
  // A real 100% is not the reserve's to lift.
  w.list[0].reservePercent = 30;
  w.list[0].lastUsage = { limits: [L(100, w.now + 3_600_000)], at: w.now };
  w.rotation.keepReserve(null);
  w.list[0].reservePercent = 0;
  w.rotation.keepReserve(null);
  assert.ok(w.rotation.state.limited.has('a'), 'a used-up window stays marked');
  // Both on reserve: nothing to move to, chats stay where they are.
  const both = world([
    { name: 'default', configDir: null, email: 'a', reservePercent: 50 },
    { name: 'b', configDir: '/b', email: 'b', reservePercent: 50 },
  ]);
  both.list[1].lastUsage = { limits: [L(60, both.now + 3_600_000)], at: both.now };
  both.list[0].lastUsage = { limits: [L(60, both.now + 3_600_000)], at: both.now };
  both.rotation.keepReserve('/b');
  assert.deepEqual(both.rotation.keepReserve(null), { until: both.now + 3_600_000, movedTo: null });
  assert.equal(both.def, null);
  // ...and a queued retry still runs on a reserve rather than not at all.
  assert.equal(both.rotation.beforeRetry('x'), null);
  assert.equal(both.rotation.of('x'), null);
});

test('a reserve keeps rotation off an account before it is refused', () => {
  const w = world([
    { name: 'default', configDir: null, email: 'a' },
    { name: 'b', configDir: '/b', email: 'b', reservePercent: 50 },
    { name: 'c', configDir: '/c', email: 'c' },
  ]);
  w.list[1].lastUsage = { limits: [L(55, w.now + 3_600_000)], at: w.now };
  assert.equal(w.rotation.limited('chat1', w.now + 3_600_000).switchedTo, 'c');
});
