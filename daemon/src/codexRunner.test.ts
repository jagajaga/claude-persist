// The pure parts of the Codex runner: permission mapping, approval routing,
// models, usage windows and what an error means.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyCodexError, codexApprovalRoute, codexLimitsOf, codexModelsOf, codexPolicy, codexResetAt } from './codexRunner.js';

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

test('model/list: hidden models dropped, efforts the menu cannot name left out, in order', () => {
  const models = codexModelsOf({
    data: [
      { id: 'gpt-a', displayName: 'GPT A', hidden: false, supportedReasoningEfforts: [{ reasoningEffort: 'max' }, { reasoningEffort: 'ultra' }, { reasoningEffort: 'low' }, { reasoningEffort: 'minimal' }] },
      { id: 'gpt-h', displayName: 'Hidden', hidden: true, supportedReasoningEfforts: [] },
      { model: 'gpt-b', hidden: false, supportedReasoningEfforts: [] },
    ],
  });
  assert.deepEqual(models, [
    { value: 'gpt-a', displayName: 'GPT A', effortLevels: ['low', 'max'] },
    { value: 'gpt-b', displayName: 'gpt-b', effortLevels: [] },
  ]);
});

test('usage windows from a rate-limit snapshot, resets in ms', () => {
  const limits = codexLimitsOf({
    primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: 1_800_000_000 },
    secondary: { usedPercent: 40, windowDurationMins: 10080, resetsAt: 1_800_500_000 },
  });
  assert.deepEqual(limits, [
    { window: 'five_hour', label: '5 hour limit', usedPercent: 100, resetsAt: 1_800_000_000_000 },
    { window: 'weekly', label: 'Weekly limit', usedPercent: 40, resetsAt: 1_800_500_000_000 },
  ]);
  assert.equal(codexResetAt(limits), 1_800_000_000_000);
  assert.equal(codexResetAt([{ ...limits[1] }]), null);
  assert.deepEqual(codexLimitsOf({ primary: { usedPercent: 5, windowDurationMins: 120, resetsAt: null }, secondary: null }), [
    { window: 'minutes_120', label: '2 hour limit', usedPercent: 5, resetsAt: null },
  ]);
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
