import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ReserveStore, clampReserve, reserveReachedUntil } from './reserve.js';

const now = 1_000_000;
const win = (utilization: number, resetsAt: number) => ({ utilization, resetsAt, status: 'allowed' as const });

test('an account within its share is usable', () => {
  assert.equal(reserveReachedUntil({ five_hour: win(79, now + 10) }, 20, now), null);
});

test('reaching 100 minus the reserve on any plan window spends it until that window resets', () => {
  assert.equal(reserveReachedUntil({ five_hour: win(80, now + 10) }, 20, now), now + 10);
  assert.equal(reserveReachedUntil({ seven_day: win(95, now + 99) }, 10, now), now + 99);
});

test('with two windows past the line, it waits for the later reset', () => {
  assert.equal(reserveReachedUntil({ five_hour: win(90, now + 10), seven_day: win(85, now + 500) }, 20, now), now + 500);
});

test('no reserve, paid overage, an old reading or no percentage never spend it', () => {
  assert.equal(reserveReachedUntil({ five_hour: win(100, now + 10) }, 0, now), null);
  assert.equal(reserveReachedUntil({ overage: win(100, now + 10) }, 50, now), null);
  assert.equal(reserveReachedUntil({ five_hour: win(99, now - 1) }, 20, now), null);
  assert.equal(reserveReachedUntil({ five_hour: { utilization: null, resetsAt: now + 10, status: 'allowed' } }, 20, now), null);
  assert.equal(reserveReachedUntil(undefined, 20, now), null);
});

test('a reserve is a whole percent from 0 to 90', () => {
  assert.equal(clampReserve(20.4), 20);
  assert.equal(clampReserve(-5), 0);
  assert.equal(clampReserve(150), 90);
  assert.equal(clampReserve('x'), 0);
});

test('reserves are kept across restarts', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'reserve-')), 'r.json');
  const a = new ReserveStore(file);
  assert.equal(a.set('/acc/one', 30), 30);
  a.set('', 10);
  assert.equal(new ReserveStore(file).get('/acc/one'), 30);
  assert.equal(new ReserveStore(file).get(''), 10);
  a.set('/acc/one', 0);
  assert.equal(new ReserveStore(file).get('/acc/one'), 0);
});
