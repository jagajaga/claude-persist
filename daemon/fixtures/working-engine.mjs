#!/usr/bin/env node
// A stand-in for Claude Code (`working-engine.mjs claude`) and `agy acp`
// (`working-engine.mjs agy`) that works for as long as a test wants, for what
// happens to a turn when the server is updated or dies under it.
//
// ENGINE_WORK is a folder. A turn streams "tick<n> " every 50 ms until
// <folder>/finish-<text of the message> exists. A file `ask` put there makes it
// ask to run `touch <its content>`; the answer is written to `answered`. `fork`
// makes Claude report a subagent, `forked` its end. Each turn is a line in `turns`.
//
// As Claude Code 2 was seen to, a second `initialize` is answered like the
// first, and questions still open are then asked again under their old ids.
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const dir = process.env.ENGINE_WORK;
const kind = process.argv[2];
const out = (m) => process.stdout.write(`${JSON.stringify(m)}\n`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const take = (name) => {
  const file = path.join(dir, name);
  if (!fs.existsSync(file)) return null;
  const text = fs.readFileSync(file, 'utf8');
  fs.unlinkSync(file);
  return text;
};
let stopped = false;

async function turn(said, speak) {
  fs.appendFileSync(path.join(dir, 'turns'), `${process.pid} ${said}\n`);
  stopped = false;
  for (let n = 0; !stopped && !fs.existsSync(path.join(dir, `finish-${said}`)); n++) {
    speak.delta(`tick${n} `);
    const what = take('ask');
    if (what !== null) void speak.ask(what.trim()).then((allow) => fs.writeFileSync(path.join(dir, 'answered'), allow ? 'allow' : 'deny'));
    if (take('fork') !== null) speak.fork?.(true);
    if (take('forked') !== null) speak.fork?.(false);
    await sleep(50);
  }
}

const waiting = new Map();
/** Sends a question and resolves to its answer. */
const question = (id, line) =>
  new Promise((resolve) => {
    waiting.set(id, { resolve, line });
    out(line);
  });
const answered = (id, value) => {
  waiting.get(id)?.resolve(value);
  waiting.delete(id);
};

function claude() {
  const session_id = process.argv.includes('--resume') ? process.argv[process.argv.indexOf('--resume') + 1] : randomUUID();
  const say = (m) => out({ ...m, session_id, uuid: randomUUID() });
  const queue = [];
  let busy = false;
  const run = async () => {
    if (busy) return;
    busy = true;
    for (let said = queue.shift(); said !== undefined; said = queue.shift()) {
      say({ type: 'system', subtype: 'init', model: 'claude-test', tools: [], mcp_servers: [], cwd: process.cwd() });
      // The chat's own turns; anything else asked of Claude (a title) is answered at once.
      if (process.env.CLAUDE_PERSIST_SESSION) {
        await turn(said, {
          delta: (text) => say({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } } }),
          ask: async (what) => {
            const input = { command: `touch ${what}` };
            const tool_use_id = `toolu_${what}`;
            say({ type: 'assistant', parent_tool_use_id: null, message: { id: randomUUID(), role: 'assistant', content: [{ type: 'tool_use', id: tool_use_id, name: 'Bash', input }] } });
            const id = randomUUID();
            const r = await question(id, { type: 'control_request', request_id: id, request: { subtype: 'can_use_tool', tool_name: 'Bash', input, tool_use_id } });
            say({ type: 'user', parent_tool_use_id: null, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id, content: 'ok' }] } });
            return r?.behavior === 'allow';
          },
          fork(on) {
            if (on) say({ type: 'system', subtype: 'task_started', task_id: 'a1', run_id: '1', tool_use_id: 'toolu_a', description: 'Look around', task_type: 'local_agent', is_backgrounded: true });
            say({ type: 'system', subtype: 'background_tasks_changed', tasks: on ? [{ task_id: 'a1', task_type: 'local_agent', description: 'Look around' }] : [] });
          },
        });
      }
      const text = `Done with ${said}.`;
      say({ type: 'assistant', parent_tool_use_id: null, message: { id: randomUUID(), role: 'assistant', content: [{ type: 'text', text }] } });
      say({ type: 'result', subtype: 'success', is_error: false, result: text, duration_ms: 1, num_turns: 1, total_cost_usd: 0, usage: { input_tokens: 1, output_tokens: 1 }, modelUsage: {} });
    }
    busy = false;
  };
  return (m) => {
    if (m.type === 'user') {
      const c = m.message.content;
      queue.push((typeof c === 'string' ? c : c.filter((b) => b.type === 'text').map((b) => b.text).join('')).trim().split('\n').at(-1));
      void run();
    } else if (m.type === 'control_request') {
      const response = m.request.subtype === 'initialize' ? { commands: [], models: [], agents: [], output_style: 'default', available_output_styles: [], account: {} } : {};
      if (m.request.subtype === 'interrupt') stopped = true;
      out({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response } });
      if (m.request.subtype === 'initialize') for (const q of waiting.values()) out(q.line);
    } else if (m.type === 'control_response') answered(m.response.request_id, m.response.response);
  };
}

function agy() {
  const sessionId = 'agy-session';
  let nextId = 1;
  const update = (u) => out({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: u } });
  return (m) => {
    if (!m.method) return answered(String(m.id), m.result);
    const reply = (result) => m.id !== undefined && out({ jsonrpc: '2.0', id: m.id, result });
    if (m.method === 'session/cancel') stopped = true;
    if (m.method !== 'session/prompt') return reply(m.method === 'initialize' ? { protocolVersion: 1, agentCapabilities: {} } : { sessionId });
    const said = m.params.prompt.filter((b) => b.type === 'text').map((b) => b.text).join('').trim().split('\n').at(-1);
    const content = (text) => ({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
    void turn(said, {
      delta: (text) => update(content(text)),
      ask: async (what) => {
        const id = String(nextId++);
        const toolCall = { toolCallId: `call_${what}`, name: 'run_command', kind: 'execute', title: `touch ${what}`, rawInput: { CommandLine: `touch ${what}` } };
        update({ sessionUpdate: 'tool_call', status: 'pending', ...toolCall });
        const options = [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }, { optionId: 'deny', name: 'Deny', kind: 'reject_once' }];
        const r = await question(id, { jsonrpc: '2.0', id, method: 'session/request_permission', params: { sessionId, toolCall, options } });
        update({ sessionUpdate: 'tool_call_update', status: 'completed', ...toolCall });
        return r?.outcome?.optionId === 'allow';
      },
    }).then(() => {
      update(content(`Done with ${said}.`));
      reply({ stopReason: stopped ? 'cancelled' : 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } });
    });
  };
}

const receive = kind === 'claude' ? claude() : agy();
const input = readline.createInterface({ input: process.stdin });
input.on('line', (line) => line.trim() && receive(JSON.parse(line)));
input.on('close', () => process.exit(0));
