// The pure parts of the Codex runner: permission mapping, approval routing,
// when a used-up account comes back, and what an error means.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyCodexError, codexApprovalRoute, codexPolicy, codexResetAt } from './codexRunner.js';
import { codexLimitsFrom } from './codexServer.js';

test('permission modes map to Codex approval policies and sandboxes', () => {
  assert.deepEqual(codexPolicy('bypassPermissions'), { approvalPolicy: 'never', sandbox: 'danger-full-access', sandboxPolicy: { type: 'dangerFullAccess' } });
  assert.equal(codexPolicy('default', true).approvalPolicy, 'never');
  assert.deepEqual(codexPolicy('plan'), { approvalPolicy: 'on-request', sandbox: 'read-only', sandboxPolicy: { type: 'readOnly', networkAccess: false } });
  for (const mode of ['default', 'acceptEdits', undefined] as const) {
    const p = codexPolicy(mode);
    assert.equal(p.approvalPolicy, 'on-request');
    assert.equal(p.sandbox, 'workspace-write');
    assert.equal(p.sandboxPolicy.type, 'workspaceWrite');
  }
});

test('approvals: bypass and super bypass allow, acceptEdits allows edits, plan refuses edits, the rest ask', () => {
  for (const kind of ['command', 'fileChange', 'permissions', 'mcp'] as const) {
    assert.equal(codexApprovalRoute(kind, 'bypassPermissions'), 'allow');
    assert.equal(codexApprovalRoute(kind, 'default', true), 'allow');
    assert.equal(codexApprovalRoute(kind, 'default'), 'ask');
  }
  assert.equal(codexApprovalRoute('fileChange', 'acceptEdits'), 'allow');
  assert.equal(codexApprovalRoute('command', 'acceptEdits'), 'ask');
  assert.equal(codexApprovalRoute('fileChange', 'plan'), 'deny');
  assert.equal(codexApprovalRoute('command', 'plan'), 'ask');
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
