import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { accessTokenOf, fetchAccountLimits } from './accountLimits.js';

test('reads windows with percent and reset time from the usage answer, ignoring unknown kinds', async () => {
  const calls: Array<{ url: string; auth: string }> = [];
  const fake = async (url: string, init: { headers: Record<string, string> }) => {
    calls.push({ url, auth: init.headers.authorization });
    return {
      status: 200,
      json: async () => ({
        five_hour: { utilization: 100, resets_at: '2026-11-25T21:59:59.686673+00:00' },
        seven_day: { utilization: 33, resets_at: '2026-11-26T10:59:59+00:00' },
        seven_day_opus: null,
        maple_sundial: { utilization: 5 },
      }),
    };
  };
  const w = await fetchAccountLimits('tok', fake);
  assert.equal(calls[0].url, 'https://api.anthropic.com/api/oauth/usage');
  assert.equal(calls[0].auth, 'Bearer tok');
  assert.equal(w?.five_hour?.utilization, 100);
  assert.equal(w?.five_hour?.resetsAt, Date.parse('2026-11-25T21:59:59.686673+00:00'));
  assert.equal(w?.seven_day?.utilization, 33);
  assert.equal(w?.seven_day_opus, undefined);
  assert.equal(Object.keys(w ?? {}).includes('maple_sundial'), false);
});

/**
 * The Fable limit is not one of the named windows: the usage answer lists it
 * only under `limits`, as a weekly limit scoped to the model. A live chat
 * reports the same limit as `seven_day_overage_included` ("Fable limit" in
 * Claude Code), so it is kept under that kind.
 */
test('the Fable weekly limit is read from the scoped limits list', async () => {
  const fake = async () => ({
    status: 200,
    json: async () => ({
      seven_day: { utilization: 53, resets_at: '2026-12-10T10:59:59+00:00' },
      seven_day_opus: null,
      limits: [
        { kind: 'session', group: 'session', percent: 2, resets_at: '2026-12-09T21:00:00+00:00', scope: null },
        { kind: 'weekly_all', group: 'weekly', percent: 53, resets_at: '2026-12-10T11:00:00+00:00', scope: null },
        {
          kind: 'weekly_scoped', group: 'weekly', percent: 6, percent_precise: 5.4,
          resets_at: '2026-12-10T11:00:00.223083+00:00',
          scope: { model: { id: null, display_name: 'Fable' }, surface: null },
        },
        { kind: 'weekly_scoped', group: 'weekly', percent: 9, resets_at: '2026-12-10T11:00:00+00:00', scope: { model: null, surface: 'cowork' } },
      ],
    }),
  });
  const w = await fetchAccountLimits('tok', fake);
  assert.equal(w?.seven_day_overage_included?.utilization, 5.4);
  assert.equal(w?.seven_day_overage_included?.resetsAt, Date.parse('2026-12-10T11:00:00.223083+00:00'));
  assert.equal(w?.seven_day?.utilization, 53, 'the named windows are read as before');
  assert.equal(w?.seven_day_opus, undefined, 'a limit scoped to something else is not taken for a model one');
});

test('an Opus or Sonnet weekly limit in the scoped list lands on its own window', async () => {
  const fake = async () => ({
    status: 200,
    json: async () => ({
      limits: [
        { kind: 'weekly_scoped', percent: 40, resets_at: '2026-12-10T11:00:00+00:00', scope: { model: { display_name: 'Opus' } } },
        { kind: 'weekly_scoped', percent: 12, resets_at: '2026-12-10T11:00:00+00:00', scope: { model: { display_name: 'Sonnet' } } },
      ],
    }),
  });
  const w = await fetchAccountLimits('tok', fake);
  assert.equal(w?.seven_day_opus?.utilization, 40);
  assert.equal(w?.seven_day_sonnet?.utilization, 12);
});

test('a refused or failed read is no reading, not an empty one', async () => {
  assert.equal(await fetchAccountLimits('t', async () => ({ status: 401, json: async () => ({}) })), null);
  assert.equal(await fetchAccountLimits('t', async () => { throw new Error('offline'); }), null);
});

test('the token comes from the account\'s own credentials; none when never signed in', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-lim-'));
  const dir = path.join(home, 'a');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'AT' }, mcpOAuth: {} }));
  assert.equal(accessTokenOf(dir, home), 'AT');
  fs.writeFileSync(path.join(dir, '.credentials.json'), JSON.stringify({ mcpOAuth: { x: {} } }));
  assert.equal(accessTokenOf(dir, home), null);
  assert.equal(accessTokenOf(path.join(home, 'none'), home), null);
});
