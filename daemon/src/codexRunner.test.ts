// The pure parts of the Codex runner: permission mapping, approval routing,
// when a used-up account comes back, and what an error means.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CODEX_BYPASS_POLICY, classifyCodexError, codexApprovalRoute, codexPolicy, codexReadOnlyCommand, codexResetAt } from './codexRunner.js';
import { codexLimitsFrom } from './codexServer.js';

test('every mode runs without the Codex sandbox; only bypass skips approvals, still passing on MCP forms', () => {
  const full = { sandbox: 'danger-full-access', sandboxPolicy: { type: 'dangerFullAccess' } };
  assert.deepEqual(codexPolicy('bypassPermissions'), { approvalPolicy: CODEX_BYPASS_POLICY, ...full });
  assert.deepEqual(codexPolicy('default', true), { approvalPolicy: CODEX_BYPASS_POLICY, ...full });
  assert.deepEqual(codexPolicy('plan', true), { approvalPolicy: CODEX_BYPASS_POLICY, ...full });
  // Nothing is asked but a form: 'never' would have Codex decline every form itself.
  assert.deepEqual(CODEX_BYPASS_POLICY, {
    granular: { sandbox_approval: false, rules: false, skill_approval: false, request_permissions: false, mcp_elicitations: true },
  });
  for (const mode of ['default', 'acceptEdits', 'plan', undefined] as const) {
    assert.deepEqual(codexPolicy(mode), { approvalPolicy: 'untrusted', ...full });
  }
});

test('approvals: bypass allows all, acceptEdits allows edits, plan refuses edits and commands, the rest ask', () => {
  for (const kind of ['command', 'fileChange', 'permissions', 'mcp'] as const) {
    assert.equal(codexApprovalRoute(kind, 'bypassPermissions'), 'allow');
    assert.equal(codexApprovalRoute(kind, 'default', true), 'allow');
    assert.equal(codexApprovalRoute(kind, 'plan', true), 'allow');
    assert.equal(codexApprovalRoute(kind, 'default'), 'ask');
  }
  assert.equal(codexApprovalRoute('fileChange', 'acceptEdits'), 'allow');
  assert.equal(codexApprovalRoute('command', 'acceptEdits'), 'ask');
  assert.equal(codexApprovalRoute('fileChange', 'plan'), 'deny');
  assert.equal(codexApprovalRoute('command', 'plan'), 'deny');
  assert.equal(codexApprovalRoute('permissions', 'plan'), 'deny');
  for (const mode of ['default', 'acceptEdits', 'plan'] as const) assert.equal(codexApprovalRoute('command', mode, false, true), 'allow');
  assert.equal(codexApprovalRoute('fileChange', 'plan', false, true), 'deny');
});

test('a command only reads when Codex parsed every part as a read and nothing in it writes', () => {
  const ls = [{ type: 'listFiles', command: 'ls', path: null }];
  assert.equal(codexReadOnlyCommand("/bin/bash -lc ls", ls), true);
  assert.equal(codexReadOnlyCommand("/bin/bash -lc 'cat a.txt'", [{ type: 'read', command: 'cat a.txt', name: 'a.txt', path: 'a.txt' }]), true);
  assert.equal(codexReadOnlyCommand("/bin/bash -lc 'rg -i foo'", [{ type: 'search', command: 'rg -i foo', query: 'foo', path: null }]), true);
  assert.equal(codexReadOnlyCommand("/bin/bash -lc 'touch x'", [{ type: 'unknown', command: 'touch x' }]), false);
  assert.equal(codexReadOnlyCommand("/bin/bash -lc 'ls; touch x'", [...ls, { type: 'unknown', command: 'touch x' }]), false);
  assert.equal(codexReadOnlyCommand('/bin/bash -lc ls', []), false);
  assert.equal(codexReadOnlyCommand('/bin/bash -lc ls', undefined), false);
  for (const line of ['ls > out', 'cat a; rm b', 'ls && rm b', 'cat $(rm x)', 'cat `rm x`', 'find . -delete', 'find . -exec rm {} +', 'sed -i s/a/b/ f', 'sed -Ei s/a/b/ f']) {
    assert.equal(codexReadOnlyCommand(`/bin/bash -lc '${line}'`, [{ type: 'search', command: line, query: null, path: null }]), false, line);
  }
});

test('a used-up account comes back when its full window resets', () => {
  const limits = codexLimitsFrom({
    primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: 1_800_000_000 },
    secondary: { usedPercent: 40, windowDurationMins: 10080, resetsAt: 1_800_500_000 },
  });
  assert.equal(codexResetAt(limits), 1_800_000_000_000);
  assert.equal(codexResetAt([{ ...limits[1] }]), null);
});

test('what an error means: limit, login, overload or other', () => {
  assert.equal(classifyCodexError({ message: 'x', codexErrorInfo: 'usageLimitExceeded' }), 'limit');
  assert.equal(classifyCodexError({ message: 'x', codexErrorInfo: 'rateLimitExceeded' }), 'limit');
  assert.equal(classifyCodexError({ message: 'x', codexErrorInfo: 'unauthorized' }), 'auth');
  assert.equal(classifyCodexError({ message: 'x', codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 401 } } }), 'auth');
  assert.equal(classifyCodexError({ message: 'x', codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: 429 } } }), 'limit');
  assert.equal(classifyCodexError({ message: 'x', codexErrorInfo: 'serverOverloaded' }), 'overload');
  assert.equal(classifyCodexError({ message: 'x', codexErrorInfo: { responseStreamConnectionFailed: { httpStatusCode: 503 } } }), 'overload');
  assert.equal(classifyCodexError({ message: "You've hit your usage limit." }), 'limit');
  assert.equal(classifyCodexError({ message: 'Your access token could not be refreshed; please log in again' }), 'auth');
  assert.equal(classifyCodexError({ message: 'x', codexErrorInfo: 'contextWindowExceeded' }), 'other');
});
