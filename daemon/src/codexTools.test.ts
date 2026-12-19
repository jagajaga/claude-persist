import { test } from 'node:test';
import assert from 'node:assert/strict';
import { agentHeadline, codexItemResult, codexItemTools, diffHunks, planAsTodos } from './codexTools.js';

const one = (item: Record<string, unknown>) => {
  const tools = codexItemTools(item);
  assert.equal(tools.length, 1);
  return tools[0];
};

test('a command is Bash, with Claude’s argument names first and Codex’s after', () => {
  const t = one({ type: 'commandExecution', id: 'c1', command: "/bin/bash -lc 'npm test'", cwd: '/w', commandActions: [{ type: 'unknown', command: 'npm test' }] });
  assert.equal(t.toolName, 'Bash');
  assert.equal(t.id, 'c1');
  assert.equal(t.input.command, "/bin/bash -lc 'npm test'");
  assert.deepEqual(Object.keys(t.input), ['command', 'cwd', 'commandActions']);
});

test('a lone read, search or listing is drawn as Read, Grep or LS', () => {
  const read = one({ type: 'commandExecution', id: 'r', command: 'cat a.ts', cwd: '/w', commandActions: [{ type: 'read', command: 'cat a.ts', name: 'a.ts', path: '/w/a.ts' }] });
  assert.equal(read.toolName, 'Read');
  assert.equal(read.input.file_path, '/w/a.ts');
  assert.equal(Object.keys(read.input)[0], 'file_path');
  const grep = one({ type: 'commandExecution', id: 'g', command: 'rg foo src', cwd: '/w', commandActions: [{ type: 'search', command: 'rg foo src', query: 'foo', path: 'src' }] });
  assert.equal(grep.toolName, 'Grep');
  assert.deepEqual([grep.input.pattern, grep.input.path], ['foo', 'src']);
  const ls = one({ type: 'commandExecution', id: 'l', command: 'ls', cwd: '/w', commandActions: [{ type: 'listFiles', command: 'ls', path: null }] });
  assert.equal(ls.toolName, 'LS');
  assert.equal(ls.input.path, '/w');
  // A pipeline of several actions is just Bash.
  const many = one({ type: 'commandExecution', id: 'm', command: 'cat a | rg b', cwd: '/w', commandActions: [{ type: 'read', command: 'cat a', name: 'a', path: '/w/a' }, { type: 'search', command: 'rg b', query: 'b', path: null }] });
  assert.equal(many.toolName, 'Bash');
});

test('a file change is one Write or Edit card per file', () => {
  const tools = codexItemTools({
    type: 'fileChange',
    id: 'f1',
    status: 'inProgress',
    changes: [
      { path: '/w/new.txt', kind: { type: 'add' }, diff: 'hello\nworld\n' },
      { path: '/w/a.ts', kind: { type: 'update', move_path: null }, diff: '@@ -1,3 +1,3 @@\n const a = 1;\n-const b = 2;\n+const b = 3;\n const c = 4;\n' },
      { path: '/w/b.ts', kind: { type: 'update', move_path: null }, diff: '--- a/b.ts\n+++ b/b.ts\n@@ -1 +1 @@\n-x\n+y\n@@ -9 +9 @@\n-p\n+q\n' },
      { path: '/w/gone.ts', kind: { type: 'delete' }, diff: '@@ -1,2 +0,0 @@\n-one\n-two\n' },
    ],
  });
  assert.deepEqual(tools.map((t) => [t.id, t.toolName]), [
    ['f1', 'Write'],
    ['f1#1', 'Edit'],
    ['f1#2', 'MultiEdit'],
    ['f1#3', 'Edit'],
  ]);
  assert.deepEqual([tools[0].input.file_path, tools[0].input.content], ['/w/new.txt', 'hello\nworld\n']);
  assert.deepEqual(Object.keys(tools[1].input).slice(0, 3), ['file_path', 'old_string', 'new_string']);
  assert.equal(tools[1].input.old_string, 'const a = 1;\nconst b = 2;\nconst c = 4;');
  assert.equal(tools[1].input.new_string, 'const a = 1;\nconst b = 3;\nconst c = 4;');
  assert.deepEqual(tools[2].input.edits, [
    { old_string: 'x', new_string: 'y' },
    { old_string: 'p', new_string: 'q' },
  ]);
  assert.deepEqual([tools[3].input.old_string, tools[3].input.new_string], ['one\ntwo', '']);
  // Codex's own diff stays, after Claude's names.
  assert.equal(typeof tools[1].input.diff, 'string');
});

test('a new file given as a diff of added lines is written as its content', () => {
  const t = one({ type: 'fileChange', id: 'f', changes: [{ path: '/w/x', kind: { type: 'add' }, diff: '@@ -0,0 +1,2 @@\n+a\n+b\n' }] });
  assert.equal(t.input.content, 'a\nb');
});

test('MCP calls are mcp__server__tool with their arguments', () => {
  const t = one({ type: 'mcpToolCall', id: 'm', server: 'taskboard', tool: 'update', status: 'inProgress', arguments: { note: 'hi' } });
  assert.equal(t.toolName, 'mcp__taskboard__update');
  assert.deepEqual(t.input, { note: 'hi' });
});

test('web searches and page opens are WebSearch and WebFetch', () => {
  assert.deepEqual(one({ type: 'webSearch', id: 'w', query: 'node test runner', action: { type: 'search', query: 'node test runner', queries: null } }), {
    id: 'w',
    toolName: 'WebSearch',
    input: { query: 'node test runner' },
  });
  const fetch = one({ type: 'webSearch', id: 'w2', query: '', action: { type: 'openPage', url: 'https://example.com' } });
  assert.equal(fetch.toolName, 'WebFetch');
  assert.equal(fetch.input.url, 'https://example.com');
});

test('subagents are Agent, SendMessage, TaskOutput and TaskStop', () => {
  const spawn = one({ type: 'collabAgentToolCall', id: 's', tool: 'spawnAgent', status: 'inProgress', senderThreadId: 't0', receiverThreadIds: [], prompt: 'Review the parser\nin depth', model: null, reasoningEffort: null, agentsStates: {} });
  assert.equal(spawn.toolName, 'Agent');
  assert.deepEqual([spawn.input.description, spawn.input.prompt], ['Review the parser', 'Review the parser\nin depth']);
  assert.equal(one({ type: 'collabAgentToolCall', id: 'x', tool: 'sendInput', receiverThreadIds: ['t1'], prompt: 'more', agentsStates: {} }).toolName, 'SendMessage');
  assert.equal(one({ type: 'collabAgentToolCall', id: 'y', tool: 'wait', receiverThreadIds: ['t1'], prompt: null, agentsStates: {} }).toolName, 'TaskOutput');
  assert.equal(one({ type: 'collabAgentToolCall', id: 'z', tool: 'closeAgent', receiverThreadIds: ['t1'], prompt: null, agentsStates: {} }).toolName, 'TaskStop');
});

test('messages, reasoning and compaction are not tool cards', () => {
  for (const type of ['agentMessage', 'reasoning', 'userMessage', 'contextCompaction']) assert.deepEqual(codexItemTools({ type, id: 'i' }), []);
});

test('results: output, exit codes, declines and created/edited files', () => {
  assert.deepEqual(codexItemResult({ type: 'commandExecution', status: 'completed', aggregatedOutput: 'ok\r\n', exitCode: 0 }), { summary: 'ok\n', isError: false });
  assert.deepEqual(codexItemResult({ type: 'commandExecution', status: 'failed', aggregatedOutput: '', exitCode: 2 }), { summary: 'Exit code 2', isError: true });
  assert.deepEqual(codexItemResult({ type: 'commandExecution', status: 'declined' }), { summary: 'Declined', isError: true });
  const change = { type: 'fileChange', status: 'completed', changes: [{ path: '/a', kind: { type: 'add' }, diff: '' }, { path: '/b', kind: { type: 'update' }, diff: '' }] };
  assert.equal(codexItemResult(change, 0).summary, 'Created /a');
  assert.equal(codexItemResult(change, 1).summary, 'Edited /b');
  assert.deepEqual(codexItemResult({ type: 'mcpToolCall', status: 'completed', result: { content: [{ type: 'text', text: 'done' }] }, error: null }), { summary: 'done', isError: false });
  assert.deepEqual(codexItemResult({ type: 'mcpToolCall', status: 'failed', result: null, error: { message: 'boom' } }), { summary: 'boom', isError: true });
});

test('diffHunks drops hunks that change nothing and reads headerless diffs', () => {
  assert.deepEqual(diffHunks('-a\n+b\n'), [{ old_string: 'a', new_string: 'b' }]);
  assert.deepEqual(diffHunks('@@ -1 +1 @@\n same\n'), []);
});

test('a plan is TodoWrite’s list', () => {
  assert.deepEqual(planAsTodos([{ step: 'A', status: 'completed' }, { step: 'B', status: 'inProgress' }, { step: 'C', status: 'pending' }]), {
    todos: [
      { content: 'A', status: 'completed', activeForm: 'A' },
      { content: 'B', status: 'in_progress', activeForm: 'B' },
      { content: 'C', status: 'pending', activeForm: 'C' },
    ],
  });
});

test('a search’s result lists what it found; a spawn says the agent was launched, as Claude’s card does', () => {
  // As codex-cli 0.179.0 reported a real search.
  const search = {
    type: 'webSearch',
    id: 'w',
    query: 'site:nodejs.org current stable Node.js release',
    action: { type: 'search', query: 'site:nodejs.org current stable Node.js release', queries: null },
    results: [
      { type: 'text_result', domain: 'nodejs.org', ref_id: 'turn0search0', snippet: '…', title: 'Node.js — Node.js Releases' },
      { type: 'text_result', domain: 'nodejs.org', ref_id: 'turn0search1', snippet: '…', title: 'Download Node.js' },
    ],
  };
  assert.deepEqual(codexItemResult(search), {
    summary: 'Searched: site:nodejs.org current stable Node.js release\n- Node.js — Node.js Releases (nodejs.org)\n- Download Node.js (nodejs.org)',
    isError: false,
  });
  const spawn = { type: 'collabAgentToolCall', id: 's', tool: 'spawnAgent', status: 'completed', receiverThreadIds: ['t1'], prompt: 'x', agentsStates: { t1: { status: 'pendingInit', message: null } } };
  assert.deepEqual(codexItemResult(spawn), { summary: 'Async agent launched successfully.\nagentId: t1', isError: false });
  // A prompt's board tag is not what the agent is for.
  const tagged = one({ type: 'collabAgentToolCall', id: 's2', tool: 'spawnAgent', status: 'inProgress', receiverThreadIds: [], prompt: '[task:x/Build] Fix the parser\nthoroughly', agentsStates: {} });
  assert.equal(tagged.input.description, 'Fix the parser');
  assert.equal(agentHeadline(undefined), undefined);
});
