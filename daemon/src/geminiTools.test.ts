import { test } from 'node:test';
import assert from 'node:assert/strict';
import { asClaudeTool } from './geminiTools.js';

test('a Gemini command is shown as Bash, with its summary as the description', () => {
  assert.deepEqual(asClaudeTool('run_command', { CommandLine: 'ls -la', WaitMsBeforeAsync: 5000, toolSummary: 'List files' }), {
    toolName: 'Bash',
    input: { command: 'ls -la', description: 'List files' },
  });
});

test('reading, writing, editing and searching take Claude names and argument names', () => {
  assert.deepEqual(asClaudeTool('read_file', { Path: '/a/b.md' }), { toolName: 'Read', input: { file_path: '/a/b.md' } });
  assert.deepEqual(asClaudeTool('write_to_file', { TargetFile: '/a', CodeContent: 'x' }), { toolName: 'Write', input: { file_path: '/a', content: 'x' } });
  assert.equal(asClaudeTool('replace_file_content', { TargetFile: '/a' }).toolName, 'Edit');
  assert.deepEqual(asClaudeTool('grep_search', { Query: 'foo', SearchPath: '/src' }), { toolName: 'Grep', input: { pattern: 'foo', path: '/src' } });
  assert.deepEqual(asClaudeTool('list_dir', { DirectoryPath: '/x' }), { toolName: 'LS', input: { path: '/x' } });
});

test('an MCP call is shown as the tool it calls', () => {
  assert.deepEqual(asClaudeTool('call_mcp_tool', { Arguments: { note: 'hi' }, ServerName: 'taskboard', ToolName: 'update' }), {
    toolName: 'mcp__taskboard__update',
    input: { note: 'hi' },
  });
});

test('a tool it does not know is left as it came', () => {
  const input = { Action: 'status' };
  assert.deepEqual(asClaudeTool('manage_task', input), { toolName: 'manage_task', input });
});
