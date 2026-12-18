import { test } from 'node:test';
import assert from 'node:assert/strict';
import { asClaudeTool } from './geminiTools.js';

test('a Gemini command is shown as Bash, its summary as the description, its own fields kept', () => {
  const shown = asClaudeTool('run_command', { CommandLine: 'ls -la', WaitMsBeforeAsync: 5000, toolSummary: 'List files' });
  assert.equal(shown.toolName, 'Bash');
  assert.deepEqual(Object.keys(shown.input).slice(0, 2), ['command', 'description'], 'Claude names first: a card reads the first');
  assert.equal(shown.input.command, 'ls -la');
  assert.equal(shown.input.description, 'List files');
  assert.equal(shown.input.WaitMsBeforeAsync, 5000);
});

test('reading, writing, editing and searching take Claude names', () => {
  assert.equal(asClaudeTool('read_file', { Path: '/a/b.md' }).input.file_path, '/a/b.md');
  const write = asClaudeTool('write_to_file', { TargetFile: '/a', CodeContent: 'x' });
  assert.equal(write.toolName, 'Write');
  assert.equal(write.input.content, 'x');
  assert.equal(asClaudeTool('grep_search', { Query: 'foo' }).input.pattern, 'foo');
  assert.equal(asClaudeTool('list_dir', { DirectoryPath: '/x' }).toolName, 'LS');
});

test("an edit keeps Antigravity's chunks, which the apps draw the diff from", () => {
  const chunks = [{ TargetContent: 'a', ReplacementContent: 'b' }];
  const edit = asClaudeTool('multi_replace_file_content', { TargetFile: '/f', ReplacementChunks: chunks });
  assert.equal(edit.toolName, 'MultiEdit');
  assert.equal(edit.input.file_path, '/f');
  assert.deepEqual(edit.input.ReplacementChunks, chunks);
  assert.equal(asClaudeTool('replace_file_content', { TargetFile: '/f', TargetContent: 'a', ReplacementContent: 'b' }).input.ReplacementContent, 'b');
});

test('a subagent is an Agent card named for what it does', () => {
  const one = asClaudeTool('invoke_subagent', { Prompt: '[task:x/Build]\nFix the mutants' });
  assert.equal(one.toolName, 'Agent');
  assert.equal(one.input.description, '[task:x/Build]');
  const many = asClaudeTool('invoke_subagent', { Subagents: [{ Description: 'review A2' }, { Prompt: 'build B\nmore' }] });
  assert.equal(many.input.description, 'review A2 · build B');
});

test('messages, tasks and plan mode take the names Claude gives them', () => {
  const msg = asClaudeTool('send_message', { Message: 'Speed up!\n1. do this' });
  assert.equal(msg.toolName, 'SendMessage');
  assert.equal(msg.input.summary, 'Speed up!');
  assert.equal(asClaudeTool('manage_task', { Action: 'kill', TaskId: 't1' }).toolName, 'TaskStop');
  assert.equal(asClaudeTool('manage_task', { Action: 'kill', TaskId: 't1' }).input.task_id, 't1');
  assert.equal(asClaudeTool('manage_task', { Action: 'status', TaskId: 't1' }).toolName, 'TaskOutput');
  assert.equal(asClaudeTool('manage_subagents', { Action: 'list' }).toolName, 'ListAgents');
  assert.equal(asClaudeTool('exit_plan_mode', { Plan: '# Plan' }).toolName, 'ExitPlanMode');
  assert.equal(asClaudeTool('enter_plan_mode', {}).toolName, 'EnterPlanMode');
});

test('an MCP call is shown as the tool it calls', () => {
  assert.deepEqual(asClaudeTool('call_mcp_tool', { Arguments: { note: 'hi' }, ServerName: 'taskboard', ToolName: 'update' }), {
    toolName: 'mcp__taskboard__update',
    input: { note: 'hi' },
  });
});

test('a tool it does not know is left as it came', () => {
  const input = { Foo: 'bar' };
  assert.deepEqual(asClaudeTool('swarm', input), { toolName: 'swarm', input });
});
