import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import {
  GEMINI_STATUS_TTL_MS,
  GeminiLogins,
  GeminiState,
  agyBinary,
  extractGoogleUrl,
  geminiEmail,
  geminiQuotaBack,
  groupGeminiModels,
  parseModels,
  parseUsage,
  splitGeminiModelId,
} from './gemini.js';
import { buildHandoff, handoffLines } from './handoff.js';
import { toolSummary } from './geminiRunner.js';
import { geminiWaitFrom, isGeminiAuthError, isGeminiQuota } from './session.js';
import type { ChatEvent, PersistedEvent } from '@claude-persist/shared';

test('usage: each tab-separated line is a quota, with its reset when given', () => {
  const text =
    'Gemini Models\tWeekly Limit Remaining\t87%\t2026-12-17T01:11:27Z\n' +
    'Gemini Models\tFive Hour Limit Remaining\t100%\t2026-12-10T06:11:41Z\n' +
    'Claude and GPT models\tWeekly Limit Remaining\t100%\t\n' +
    'Fetching...\n';
  assert.deepEqual(parseUsage(text), [
    { group: 'Gemini Models', window: 'Weekly Limit', remaining: 87, resetsAt: Date.parse('2026-12-17T01:11:27Z') },
    { group: 'Gemini Models', window: 'Five Hour Limit', remaining: 100, resetsAt: Date.parse('2026-12-10T06:11:41Z') },
    { group: 'Claude and GPT models', window: 'Weekly Limit', remaining: 100, resetsAt: null },
  ]);
});

test('models: grouped by base model with sorted effortLevels, orchestrators without effort, Claude marked via Google', () => {
  const stdout =
    'Fetching available models...\n' +
    'gemini-4-neon-high\tGemini 4 Neon (High)\n' +
    'gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)\n' +
    'gemini-4-neon-medium\tGemini 4 Neon (Medium)\n' +
    'gemini-4-neon-low\tGemini 4 Neon (Low)\n' +
    'gemini-4-carbon-high\tGemini 4 Carbon (High)\n' +
    'gemini-4-carbon-low\tGemini 4 Carbon (Low)\n' +
    'gemini-pro-orchestrator-neon\tOrchestrator (Neon)\n' +
    'gemini-pro-orchestrator\tOrchestrator (Carbon)\n' +
    'claude-opus-5-5-high\tClaude Opus 5.5 (High)\n' +
    'claude-opus-5-5-low\tClaude Opus 5.5 (Low)\n';
  assert.deepEqual(parseModels(stdout), [
    { value: 'gemini-4-neon', displayName: 'Gemini 4 Neon', effortLevels: ['low', 'medium', 'high', 'xhigh'] },
    { value: 'gemini-4-carbon', displayName: 'Gemini 4 Carbon', effortLevels: ['low', 'high'] },
    { value: 'gemini-pro-orchestrator-neon', displayName: 'Orchestrator (Neon)', effortLevels: [] },
    { value: 'gemini-pro-orchestrator', displayName: 'Orchestrator (Carbon)', effortLevels: [] },
    { value: 'claude-opus-5-5', displayName: 'Claude Opus 5.5 · via Google', effortLevels: ['low', 'high'] },
  ]);
  assert.deepEqual(splitGeminiModelId('gemini-4-neon-xhigh'), { model: 'gemini-4-neon', effort: 'xhigh' });
  assert.deepEqual(splitGeminiModelId('gemini-pro-orchestrator-neon'), { model: 'gemini-pro-orchestrator-neon' });
  assert.deepEqual(groupGeminiModels([{ value: 'claude-sonnet-5-5', displayName: 'Claude Sonnet 5.5 · via Google' }]), [
    { value: 'claude-sonnet-5-5', displayName: 'Claude Sonnet 5.5 · via Google', effortLevels: [] },
  ]);
});

test('binary: the setting wins, then ~/.local/agy/agy, then PATH', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-agy-bin-'));
  const make = (p: string): string => {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, '#!/bin/sh\n');
    fs.chmodSync(p, 0o755);
    return p;
  };
  const onPath = make(path.join(dir, 'bin', 'agy'));
  assert.equal(agyBinary({ PATH: path.join(dir, 'bin') }, path.join(dir, 'home')), onPath);
  const installed = make(path.join(dir, 'home', '.local', 'agy', 'agy'));
  assert.equal(agyBinary({ PATH: path.join(dir, 'bin') }, path.join(dir, 'home')), installed);
  const chosen = make(path.join(dir, 'elsewhere', 'agy'));
  assert.equal(agyBinary({ PATH: path.join(dir, 'bin'), CLAUDE_PERSIST_AGY: chosen }, path.join(dir, 'home')), chosen);
  assert.equal(agyBinary({ PATH: '' }, path.join(dir, 'nobody')), null);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('email: the active Google account Antigravity recorded', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-agy-home-'));
  assert.equal(geminiEmail(home), null);
  fs.mkdirSync(path.join(home, '.gemini'));
  fs.writeFileSync(path.join(home, '.gemini', 'google_accounts.json'), JSON.stringify({ active: 'someone@example.com', old: [] }));
  assert.equal(geminiEmail(home), 'someone@example.com');
  fs.rmSync(home, { recursive: true, force: true });
});

test('status: signed in when `agy usage` answers, believed for five minutes', async () => {
  let now = 1000;
  let calls = 0;
  let ok = true;
  const state = new GeminiState(
    () => '/fake/agy',
    () => async (args) => {
      calls++;
      assert.deepEqual(args, ['usage']);
      return { ok, stdout: ok ? 'Gemini Models\tWeekly Limit Remaining\t50%\t\n' : 'Error: Please sign in' };
    },
    () => 'someone@example.com',
    () => now,
  );
  const first = await state.read();
  assert.deepEqual(first, {
    installed: true,
    signedIn: true,
    email: 'someone@example.com',
    quotas: [{ group: 'Gemini Models', window: 'Weekly Limit', remaining: 50, resetsAt: null }],
    at: 1000,
  });
  assert.equal(state.available, true);
  now += GEMINI_STATUS_TTL_MS - 1;
  await state.read();
  assert.equal(calls, 1);
  ok = false;
  now += 2;
  const signedOut = await state.read();
  assert.equal(calls, 2);
  assert.equal(signedOut.signedIn, false);
  assert.equal(signedOut.email, null);
  assert.equal(state.available, false);
});

test('status: no agy, nothing to sign in to', async () => {
  const state = new GeminiState(() => null, () => async () => assert.fail('nothing to run'));
  const status = await state.read();
  assert.equal(status.installed, false);
  assert.equal(status.signedIn, false);
});

test('models: a session’s list is used before asking agy', async () => {
  const state = new GeminiState(() => '/fake/agy', () => async () => assert.fail('should not run'));
  state.rememberModels([{ value: 'gemini-4-neon-low', displayName: 'Gemini 4 Neon (Low)' }]);
  assert.deepEqual(await state.listModels(), [{ value: 'gemini-4-neon-low', displayName: 'Gemini 4 Neon (Low)' }]);
});

test('models: not signed in is an error, not an empty list', async () => {
  const state = new GeminiState(() => '/fake/agy', () => async () => ({ ok: false, stdout: '' }));
  await assert.rejects(state.listModels(), /not signed in/);
});

test('login url: the Google link agy prints', () => {
  const out = 'Open this link in a browser to log in with Google:\r\n\r\n  https://accounts.google.com/o/oauth2/auth?client_id=x&state=y\r\n\r\nThen paste';
  assert.equal(extractGoogleUrl(out), 'https://accounts.google.com/o/oauth2/auth?client_id=x&state=y');
});

/** A stand-in for `agy acp --login`: prints a link, accepts the code "good-code". */
const FAKE_LOGIN = `
process.stdout.write('Open this link in a browser to log in with Google:\\n\\n  https://accounts.google.com/o/oauth2/auth?client_id=x\\n\\nThen paste the authorization code:\\n');
let b = '';
process.stdin.on('data', (d) => {
  b += d;
  if (!b.includes('\\n')) return;
  if (b.trim() === 'good-code') { process.stdout.write('Logged in as someone@example.com.\\n'); process.exit(0); }
  process.stdout.write('couldn\\'t log in: token exchange failed\\n'); process.exit(1);
});`;

function fakeLogins(): GeminiLogins {
  return new GeminiLogins(() => '/fake/agy', () => undefined, () => spawn(process.execPath, ['-e', FAKE_LOGIN], { stdio: ['pipe', 'pipe', 'pipe'] }));
}

test('login: hands out the link, then signs in with the pasted code', async () => {
  const logins = fakeLogins();
  const { loginId, url } = await logins.start();
  assert.equal(url, 'https://accounts.google.com/o/oauth2/auth?client_id=x');
  await logins.finish(loginId, ' good-code \n');
});

test('login: a refused code is an error', async () => {
  const logins = fakeLogins();
  const { loginId } = await logins.start();
  await assert.rejects(logins.finish(loginId, 'bad-code'), /refused/);
  // And that sign-in is over.
  await assert.rejects(logins.finish(loginId, 'good-code'), /expired/);
});

test('tool summary: command output, else what the content says', () => {
  assert.equal(toolSummary({ rawOutput: { output: 'a\r\nb' } }), 'a\nb');
  assert.equal(toolSummary({ rawOutput: {}, content: [{ type: 'diff', path: '/w/x.txt', newText: 'hi' }] }), 'Edited /w/x.txt');
  assert.equal(toolSummary({ content: [{ type: 'content', content: { type: 'text', text: 'done it' } }] }), 'done it');
  assert.equal(toolSummary({ status: 'failed' }), 'Failed');
});

const ev = (event: ChatEvent, seq = 0): PersistedEvent => ({ seq, ts: 0, event });

test('handoff: people, answers and tools, oldest first; subagents and status left out', () => {
  assert.deepEqual(
    handoffLines([
      { type: 'user_message', text: 'Fix it' },
      { type: 'status', status: 'running' },
      { type: 'tool_use', toolName: 'Read', input: {} },
      { type: 'tool_use', toolName: 'Read', input: {} },
      { type: 'tool_use', toolName: 'Bash', input: {} },
      { type: 'assistant_text', text: 'subagent words', agent: 'helper' },
      { type: 'assistant_text', text: 'Done.' },
    ]),
    ['User: Fix it', '(tools used: Read, Bash)', 'Assistant: Done.'],
  );
});

test('handoff: nothing to say is null', () => {
  assert.equal(buildHandoff([ev({ type: 'status', status: 'idle' })], 'gemini'), null);
});

test('handoff: over the limit, the newest is kept', () => {
  const events = Array.from({ length: 40 }, (_, i) => ev({ type: 'user_message', text: `message ${i} ${'x'.repeat(500)}` }, i));
  const text = buildHandoff(events, 'claude', 3000)!;
  assert.ok(text.length < 3600);
  assert.match(text, /message 39 /);
  assert.doesNotMatch(text, /message 0 /);
  assert.match(text, /earlier messages omitted/);
  assert.match(text, /another assistant \(Gemini\)/);
});

test('Gemini comes back when every spent Gemini quota has reset', () => {
  const now = Date.parse('2026-12-10T00:00:00Z');
  const q = (group: string, window: string, remaining: number, at: string | null) => ({ group, window, remaining, resetsAt: at ? Date.parse(at) : null });
  assert.equal(
    geminiQuotaBack([q('Gemini Models', 'Five Hour Limit', 0, '2026-12-10T03:00:00Z'), q('Gemini Models', 'Weekly Limit', 0, '2026-12-14T00:00:00Z'), q('Claude and GPT models', 'Weekly Limit', 0, '2026-12-20T00:00:00Z')], now),
    Date.parse('2026-12-14T00:00:00Z'),
  );
  assert.equal(
    geminiQuotaBack(
      [q('Gemini Models', 'Five Hour Limit', 100, '2026-12-10T03:00:00Z'), q('Claude and GPT models', 'Weekly Limit', 0, '2026-12-20T00:00:00Z')],
      now,
      'claude-opus-5-5',
    ),
    Date.parse('2026-12-20T00:00:00Z'),
    'Claude models via Antigravity follow the Claude and GPT quota bucket',
  );
  assert.equal(geminiQuotaBack([q('Gemini Models', 'Five Hour Limit', 12, '2026-12-10T03:00:00Z')], now), null, 'nothing spent');
  assert.equal(geminiQuotaBack([q('Gemini Models', 'Five Hour Limit', 0, null)], now), null, 'no time given');
});

test('quota refusals are told from other failures, and their named wait is read', () => {
  assert.equal(isGeminiQuota('RESOURCE_EXHAUSTED: You have exhausted your Gemini quota.'), true);
  assert.equal(isGeminiQuota('429 Too Many Requests'), true);
  assert.equal(isGeminiQuota('Session not found'), false);
  assert.equal(geminiWaitFrom('Your quota resets in 2h 5m.'), (2 * 60 + 5) * 60_000);
  assert.equal(geminiWaitFrom('retry in 30s'), 30_000);
  assert.equal(geminiWaitFrom('quota used up'), null);
});

test('a lost Google login is told from other failures', () => {
  // What agy 1.5.28 answers session/new with when the --gemini-dir has no login.
  assert.equal(isGeminiAuthError('Authentication required'), true);
  assert.equal(isGeminiAuthError('UNAUTHENTICATED: Request had invalid authentication credentials.'), true);
  assert.equal(isGeminiAuthError('Please sign in to view account usage.'), true);
  assert.equal(isGeminiAuthError('oauth2: "invalid_grant" "Token has been expired or revoked."'), true);
  // Not ours: these must not move a chat to another Google account.
  assert.equal(isGeminiAuthError('MCP server "jira" failed to log in'), false);
  assert.equal(isGeminiAuthError('Session not found'), false);
  assert.equal(isGeminiAuthError('RESOURCE_EXHAUSTED: You have exhausted your Gemini quota.'), false);
});
