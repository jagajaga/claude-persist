import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Board } from '@claude-persist/shared';
import { applyUpdate, emptyBoard, type BoardUpdate } from './board.js';
import { Approvals, boardOptions, handleUpdate, readout, writeGuard } from './boardTool.js';

const UPDATE = 'mcp__taskboard__update';
const NOTE: BoardUpdate = { note: 'Hello' };

function access() {
  const held: { board: Board | null } = { board: null };
  return {
    held,
    read: () => held.board,
    update: (u: BoardUpdate) => (held.board = applyUpdate(held.board ?? emptyBoard(), u, { now: 1, chatSeq: 1 })),
  };
}

async function guard(approvals: Approvals, call: object) {
  const out = await writeGuard(approvals)({ hook_event_name: 'PreToolUse', tool_name: UPDATE, ...call } as never, undefined, { signal: AbortSignal.timeout(1000) });
  return (out as { hookSpecificOutput: { permissionDecision: string; permissionDecisionReason?: string } }).hookSpecificOutput;
}
const call = (id: string) => ({ _meta: { 'claudecode/toolUseId': id } });

test('the main agent writes; the same call cannot be used twice', async () => {
  const a = access();
  const approvals = new Approvals();
  assert.equal((await guard(approvals, { tool_use_id: 't1' })).permissionDecision, 'allow');
  assert.match(handleUpdate(a, approvals, NOTE, call('t1')).content[0].text, /^Saved\./);
  assert.equal(a.held.board?.note, 'Hello');
  assert.equal(handleUpdate(a, approvals, { note: 'Again' }, call('t1')).isError, true);
  assert.equal(a.held.board?.note, 'Hello');
});

test('a subagent is refused by the hook, and by the tool if the hook never ran', async () => {
  const a = access();
  const approvals = new Approvals();
  const verdict = await guard(approvals, { tool_use_id: 't1', agent_id: 'sub' });
  assert.equal(verdict.permissionDecision, 'deny');
  assert.match(verdict.permissionDecisionReason ?? '', /Only the main agent/);
  for (const extra of [call('t1'), call('never-seen'), {}, undefined]) {
    assert.equal(handleUpdate(a, approvals, NOTE, extra).isError, true);
  }
  // One approved call does not open the door for another.
  await guard(approvals, { tool_use_id: 'main' });
  assert.equal(handleUpdate(a, approvals, NOTE, call('t1')).isError, true);
  assert.equal(a.held.board, null);
});

test('a call without an id, or of another tool, is never approved', async () => {
  assert.equal((await guard(new Approvals(), {})).permissionDecision, 'deny');
  assert.equal((await guard(new Approvals(), { tool_use_id: 't', tool_name: 'Bash' })).permissionDecision, 'deny');
});

test('calls approved and never made do not pile up', () => {
  const approvals = new Approvals();
  for (let i = 0; i < 150; i++) approvals.approve(`t${i}`);
  assert.equal(approvals.take('t0'), false);
  assert.equal(approvals.take('t149'), true);
});

test('a mistake is told to the main agent as one, with nothing changed', async () => {
  const a = access();
  const approvals = new Approvals();
  await guard(approvals, { tool_use_id: 't1' });
  const answer = handleUpdate(a, approvals, { tasks: [{ id: 'new' }] }, call('t1'));
  assert.equal(answer.isError, true);
  assert.match(answer.content[0].text, /Nothing was changed: new task "new" needs a title/);
});

test('the main agent can read it back, with stages by name and the answers given', () => {
  assert.equal(readout(null), 'The board is empty.');
  const board = applyUpdate(emptyBoard(), { tasks: [{ id: 'a', title: 'A', stages: ['Draft', 'Test'], stage: 'Test' }], ask: [{ id: 'q', title: 'Q?', options: ['X', 'Y'] }] }, { now: 1, chatSeq: 1 });
  board.decisions[0].answer = 'Y';
  const said = JSON.parse(readout(board));
  assert.equal(said.tasks[0].stage, 'Test');
  assert.equal(said.decisions[0].answer, 'Y');
  assert.equal('changes' in said, false);
});

test('each query gets a server of its own, with the write guarded', () => {
  const a = boardOptions(access());
  const b = boardOptions(access());
  assert.notEqual((a.mcpServers?.taskboard as { instance: unknown }).instance, (b.mcpServers?.taskboard as { instance: unknown }).instance);
  assert.deepEqual(a.hooks?.PreToolUse?.map((h) => h.matcher), [UPDATE, 'mcp__taskboard__read']);
});
