import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AccountInfo } from '@claude-persist/shared';
import { ChatAccounts } from './chatAccounts.js';
import type { RotationState } from './rotation.js';

const account = (name: string, configDir: string | null): AccountInfo => ({ name, configDir, active: false, signedIn: true, loginExpired: false });
const ALL = [account('default', null), account('two', '/a/two'), account('three', '/a/three')];

function world(over: { default?: string | null; switchOnLimit?: boolean } = {}) {
  const own = new Map<string, string | null>();
  const moves: string[] = [];
  let now = 1_000_000;
  const rotation: RotationState = { limited: new Map(), unusable: new Set(), lastSwitchAt: 0 };
  const chats = new ChatAccounts({
    accounts: () => ALL,
    defaultAccount: () => (over.default === undefined ? null : over.default),
    ownAccount: (id) => (own.has(id) ? own.get(id) : undefined),
    setOwnAccount: (id, dir, name, reason) => {
      own.set(id, dir);
      moves.push(`${id}->${name} (${reason})`);
    },
    rotation,
    identityOf: (a) => a.configDir ?? 'default',
    switchOnLimit: () => over.switchOnLimit ?? true,
    settleMs: 5000,
    now: () => now,
  });
  return { chats, own, moves, rotation, later: (ms: number) => (now += ms) };
}

test('a limit moves only the chat that met it', () => {
  const w = world();
  const plan = w.chats.limited('a', 9_000_000);
  assert.equal(plan.switchedTo, 'two');
  assert.deepEqual(w.moves, ['a->two (rate limit on its account)']);
  assert.equal(w.chats.of('a'), '/a/two');
  assert.equal(w.chats.of('b'), null, 'the other chat is where it was');
});

test('a second chat refused by the same account moves too, at once, and not where the first was refused', () => {
  const w = world();
  w.chats.limited('a', 9_000_000);
  const plan = w.chats.limited('b', 9_000_000);
  assert.equal(plan.switchedTo, 'two', 'a move by another chat does not hold this one back');
  w.later(60_000);
  assert.equal(w.chats.limited('a', 9_000_000).switchedTo, 'three');
});

test('a chat that has just moved waits for its move to settle before moving again', () => {
  const w = world();
  w.chats.limited('a', 9_000_000);
  const again = w.chats.limited('a', 9_100_000);
  assert.equal(again.switchedTo, null);
  assert.equal(w.moves.length, 1);
});

test('with every account spent it waits for the first limit to end, and then moves there', () => {
  const w = world();
  w.chats.limited('a', 5_000_000);
  w.later(60_000);
  w.chats.limited('a', 3_000_000);
  w.later(60_000);
  const last = w.chats.limited('a', 4_000_000);
  assert.deepEqual([last.switchedTo, last.why, last.retryAt], [null, 'all-limited', 3_000_000]);
  w.later(3_000_000 - 1_120_000 + 1); // just after the limit on "two" ends; "three" is still spent
  assert.equal(w.chats.beforeRetry('a'), 'two', 'the account whose limit ended');
  assert.equal(w.chats.of('a'), '/a/two');
  w.later(2_000_000);
  assert.equal(w.chats.beforeRetry('a'), null, 'on one with room already, it stays');
});

test('a dead login moves the chat and marks the account for every chat', () => {
  const w = world();
  assert.equal(w.chats.loginFailed('a').switchedTo, 'two');
  assert.equal(w.rotation.unusable.has('default'), true);
  assert.equal(w.chats.beforeRetry('b'), 'two', 'another chat on that login is moved before its retry');
});

test('with switching off, nothing moves', () => {
  const w = world({ switchOnLimit: false });
  assert.equal(w.chats.limited('a', 9_000_000).switchedTo, null);
  assert.equal(w.chats.loginFailed('a').switchedTo, null);
  assert.deepEqual(w.moves, []);
});

test('a chat on an account that is gone runs on the default', () => {
  const w = world({ default: '/a/three' });
  w.own.set('a', '/a/deleted');
  assert.equal(w.chats.of('a'), '/a/three');
  w.own.set('a', null);
  assert.equal(w.chats.of('a'), null, 'the default ~/.claude is an account of its own');
});
