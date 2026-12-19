// A stand-in for `codex app-server`, for tests: newline-delimited JSON-RPC on
// stdio, answering from files in its CODEX_HOME. Lives in a .test file so a
// release (which drops dist/*.test.js) never carries it.
//
//   auth.json         present = signed in; its id_token names the email
//   fake.json         { planType, rateLimits } to answer with
//   fake-login-hold   present = a device-code sign-in never completes by itself
//   fake-calls.log    every method asked, and "exit <pid>" when it stops
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

/** A JWT-shaped id_token naming this login (unsigned: nothing here checks signatures). */
export function fakeIdToken(email: string, accountId = 'acct-1', plan = 'plus'): string {
  const enc = (o: unknown): string => Buffer.from(JSON.stringify(o)).toString('base64url');
  return `${enc({ alg: 'none' })}.${enc({ email, 'https://api.openai.com/auth': { chatgpt_account_id: accountId, chatgpt_plan_type: plan } })}.sig`;
}

/** Sign a CODEX_HOME in, as Codex itself would leave it. */
export function writeFakeAuth(home: string, email: string, accountId = 'acct-1'): void {
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(
    path.join(home, 'auth.json'),
    JSON.stringify({ OPENAI_API_KEY: null, tokens: { id_token: fakeIdToken(email, accountId), access_token: 'x', refresh_token: 'y', account_id: accountId } }),
  );
}

const SOURCE = String.raw`
const fs = require('node:fs');
const path = require('node:path');
const home = process.env.CODEX_HOME;
const log = (l) => { try { fs.appendFileSync(path.join(home, 'fake-calls.log'), l + '\n'); } catch {} };
process.on('exit', () => log('exit ' + process.pid));
process.on('SIGTERM', () => process.exit(0));
const send = (m) => process.stdout.write(JSON.stringify(m) + '\n');
const read = (f) => { try { return JSON.parse(fs.readFileSync(path.join(home, f), 'utf8')); } catch { return null; } };
function account() {
  const auth = read('auth.json');
  if (!auth) return null;
  const claims = JSON.parse(Buffer.from(auth.tokens.id_token.split('.')[1], 'base64url').toString());
  const fake = read('fake.json') || {};
  return { type: 'chatgpt', email: claims.email, planType: fake.planType || 'plus', workspaceName: null };
}
let buf = '';
const logins = new Map();
process.stdin.on('data', (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i); buf = buf.slice(i + 1);
    if (!line.trim()) continue;
    const m = JSON.parse(line);
    if (m.method) log(m.method);
    if (m.id === undefined) continue;
    const ok = (result) => send({ id: m.id, result });
    const fail = (message) => send({ id: m.id, error: { code: -32600, message } });
    switch (m.method) {
      case 'initialize': ok({ userAgent: 'fake/0', codexHome: home, platformFamily: 'unix', platformOs: 'linux' }); break;
      case 'account/read': ok({ account: account(), userId: null, requiresOpenaiAuth: true }); break;
      case 'account/rateLimits/read': {
        if (!account()) { fail('codex account authentication required to read rate limits'); break; }
        const fake = read('fake.json') || {};
        ok({ rateLimits: fake.rateLimits || { limitId: 'codex', primary: { usedPercent: 10, windowDurationMins: 300, resetsAt: 4102444800 }, secondary: { usedPercent: 20, windowDurationMins: 10080, resetsAt: 4102444800 }, planType: fake.planType || 'plus' }, rateLimitsByLimitId: null, ordinaryUsageAllowed: true, rateLimitResetCredits: null, accountId: null, rateLimitUpsell: null });
        break;
      }
      case 'model/list': ok({ nextCursor: null, data: [
        { id: 'gpt-mini', model: 'gpt-mini', displayName: 'GPT Mini', hidden: false, isDefault: false, defaultReasoningEffort: 'low', supportedReasoningEfforts: [{ reasoningEffort: 'minimal' }, { reasoningEffort: 'low' }, { reasoningEffort: 'high' }] },
        { id: 'gpt-big', model: 'gpt-big', displayName: 'GPT Big', hidden: false, isDefault: true, defaultReasoningEffort: 'medium', supportedReasoningEfforts: [{ reasoningEffort: 'medium' }, { reasoningEffort: 'xhigh' }, { reasoningEffort: 'ultra' }] },
        { id: 'gpt-secret', model: 'gpt-secret', displayName: 'Secret', hidden: true, isDefault: false, defaultReasoningEffort: 'low', supportedReasoningEfforts: [] },
      ] }); break;
      case 'account/login/start': {
        if (!m.params || m.params.type !== 'chatgptDeviceCode') { fail('unsupported login'); break; }
        const loginId = 'login-' + process.pid;
        ok({ type: 'chatgptDeviceCode', loginId, verificationUrl: 'https://auth.openai.com/codex/device', userCode: 'ABCD-1234' });
        if (!fs.existsSync(path.join(home, 'fake-login-hold'))) {
          logins.set(loginId, setTimeout(() => {
            const email = process.env.FAKE_CODEX_EMAIL || 'new@example.com';
            const enc = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
            const tok = enc({ alg: 'none' }) + '.' + enc({ email, 'https://api.openai.com/auth': { chatgpt_account_id: 'acct-' + email } }) + '.sig';
            fs.writeFileSync(path.join(home, 'auth.json'), JSON.stringify({ tokens: { id_token: tok, account_id: 'acct-' + email } }));
            send({ method: 'account/login/completed', params: { loginId, success: true, error: null, onboardingEntrypoint: null } });
          }, 150));
        }
        break;
      }
      case 'account/login/cancel': {
        const t = logins.get(m.params.loginId); if (t) clearTimeout(t);
        ok({ status: 'canceled' });
        send({ method: 'account/login/completed', params: { loginId: m.params.loginId, success: false, error: 'cancelled', onboardingEntrypoint: null } });
        break;
      }
      default: fail('unknown method ' + m.method);
    }
  }
});
process.stdin.on('end', () => process.exit(0));
`;

/** Write the fake into `dir` and answer its path, ready to run as `codex`. */
export function writeFakeCodex(dir: string): string {
  fs.mkdirSync(dir, { recursive: true });
  const bin = path.join(dir, 'codex');
  fs.writeFileSync(bin, `#!${process.execPath}\n${SOURCE}`);
  fs.chmodSync(bin, 0o755);
  return bin;
}

/** The pids the fake logged as started-and-stopped in this home. */
export function fakeExits(home: string): number {
  try {
    return fs.readFileSync(path.join(home, 'fake-calls.log'), 'utf8').split('\n').filter((l) => l.startsWith('exit ')).length;
  } catch {
    return 0;
  }
}

test('the fake codex answers initialize and account/read from its CODEX_HOME', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-codex-fake-'));
  try {
    const bin = writeFakeCodex(path.join(root, 'bin'));
    const home = path.join(root, 'home');
    writeFakeAuth(home, 'me@example.com');
    const input = [
      JSON.stringify({ id: 1, method: 'initialize', params: {} }),
      JSON.stringify({ id: 2, method: 'account/read', params: {} }),
    ].join('\n');
    const out = execFileSync(bin, ['app-server'], { input: `${input}\n`, env: { ...process.env, CODEX_HOME: home } }).toString();
    const lines = out.trim().split('\n').map((l) => JSON.parse(l) as { id: number; result: { account?: { email?: string } } });
    assert.equal(lines[1].result.account?.email, 'me@example.com');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
