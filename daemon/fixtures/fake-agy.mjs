#!/usr/bin/env node
// A stand-in for `agy acp` in tests: replays agy-acp-recording.jsonl so no test
// ever reaches Google.
//
// initialize and session/new answer as recorded; session/prompt replays the
// recorded turn (its updates, its permission prompt, waiting for our answer,
// and its result). Methods the recording does not cover answer the way agy
// 1.5.27 was seen to: session/resume and session/load reopen the session,
// set_model / set_mode answer {}, session/cancel ends the turn "cancelled".
//
// Knobs, by environment:
//   FAKE_AGY_LOG          append every message we receive, one JSON per line
//   FAKE_AGY_RESUME_FAIL  session/resume and session/load answer "Session not found"
//   FAKE_AGY_HANG         a prompt streams one chunk, then waits to be cancelled
//   FAKE_AGY_NO_RESUME    session/resume is unknown; session/load replays history first, as agy's does
//   FAKE_AGY_QUOTA        a prompt is refused: the quota is used up (the text says when it resets)
//   FAKE_AGY_SCRIPT       path to JSON { startUpdates, endUpdates?, hold? } for scripted tool updates
//   FAKE_AGY_ENV_LOG      write the CLAUDE_PERSIST_SESSION it was started with to this file
//   FAKE_AGY_OVERLOAD     a prompt is refused: Google's servers are overloaded (503)
//   FAKE_AGY_AUTH         session/new and session/resume refuse: not signed in (ACP auth_required)
//   FAKE_AGY_CRASH        exit at once, as a launch that fails does
//   FAKE_AGY_NO_FORK      session/fork is unknown (as it may be on an older agy)
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

if (process.env.FAKE_AGY_CRASH) {
  process.stderr.write('agy: failed to start\n');
  process.exit(1);
}
if (process.env.FAKE_AGY_ENV_LOG) {
  fs.writeFileSync(process.env.FAKE_AGY_ENV_LOG, JSON.stringify({ CLAUDE_PERSIST_SESSION: process.env.CLAUDE_PERSIST_SESSION ?? null }));
}

const here = path.dirname(fileURLToPath(import.meta.url));
const lines = fs
  .readFileSync(path.join(here, 'agy-acp-recording.jsonl'), 'utf8')
  .split('\n')
  .filter((l) => l.trim())
  .map((l) => ({ dir: l.slice(0, 2), msg: JSON.parse(l.slice(3)) }));

const sent = (method) => lines.findIndex((l) => l.dir === '>>' && l.msg.method === method);
const answerTo = (i) => lines.slice(i + 1).find((l) => l.dir === '<<' && l.msg.id === lines[i].msg.id).msg;
const initResult = answerTo(sent('initialize')).result;
const newResult = answerTo(sent('session/new')).result;
const promptAt = sent('session/prompt');
const promptId = lines[promptAt].msg.id;
/** The recorded turn: everything agy sent after the prompt, up to and including its result. */
const turn = [];
for (const l of lines.slice(promptAt + 1)) {
  turn.push(l);
  if (l.dir === '<<' && l.msg.id === promptId && !l.msg.method) break;
}

const log = process.env.FAKE_AGY_LOG;
const script = process.env.FAKE_AGY_SCRIPT ? JSON.parse(fs.readFileSync(process.env.FAKE_AGY_SCRIPT, 'utf8')) : null;
const out = (m) => process.stdout.write(`${JSON.stringify(m)}\n`);
let waitingForAnswer = null;
/** Answers that came before the replay got round to waiting for them. */
let earlyAnswers = 0;
const activePrompts = new Set();
let firstTurnDone = null;
let scriptRelease = null;

let currentModel = 'gemini-4-neon';
let currentThought = 'high';
const THOUGHT_BY_MODEL = {
  'gemini-4-neon': ['low', 'medium', 'high', 'xhigh'],
  'gemini-4-carbon': ['low', 'medium', 'high'],
  'gemini-4-hydrogen': ['low', 'medium', 'high', 'xhigh'],
  'claude-opus-5-5': ['low', 'medium', 'high'],
  'claude-sonnet-5-5': ['low', 'medium', 'high'],
};

function currentConfigOptions() {
  const base = (newResult.configOptions ?? []).filter((c) => c.id !== 'thought_level').map((c) =>
    c.id === 'model' ? { ...c, currentValue: currentModel } : c,
  );
  const levels = THOUGHT_BY_MODEL[currentModel] ?? [];
  if (!levels.length) return base;
  const names = { low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra' };
  const thought = {
    id: 'thought_level',
    name: 'Thinking Level',
    category: 'thought_level',
    type: 'select',
    currentValue: levels.includes(currentThought) ? currentThought : 'high',
    options: levels.map((v) => ({ value: v, name: names[v] ?? v })),
  };
  return [base[0], thought, ...base.slice(1)];
}

function reopened(params) {
  if (process.env.FAKE_AGY_AUTH) return { error: { code: -32000, message: 'Authentication required' } };
  if (process.env.FAKE_AGY_RESUME_FAIL) return { error: { code: -32002, message: `Session not found: ${params.sessionId}` } };
  return { result: { ...newResult, sessionId: params.sessionId } };
}

function promptTextOf(params) {
  return (Array.isArray(params?.prompt) ? params.prompt.map((b) => b?.text ?? '').join(' ') : '').trim();
}

async function playTurn(id, params) {
  const first = activePrompts.size === 0;
  activePrompts.add(id);
  if (process.env.FAKE_AGY_HANG) {
    const text = first ? 'Working on it' : `Steered: ${promptTextOf(params)}`;
    out({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: newResult.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } });
    return; // until session/cancel
  }
  if (!first && firstTurnDone) {
    if (scriptRelease) {
      const release = scriptRelease;
      scriptRelease = null;
      release();
    }
    out({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId: newResult.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `Steered: ${promptTextOf(params)}` } } },
    });
    await firstTurnDone;
    if (activePrompts.delete(id)) out({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
    return;
  }
  let resolveFirst;
  firstTurnDone = new Promise((r) => (resolveFirst = r));
  try {
    if (script) {
      for (const u of script.startUpdates ?? []) {
        if (!activePrompts.has(id)) return;
        out({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: newResult.sessionId, update: u } });
        await new Promise((r) => setTimeout(r, 2));
      }
      if (script.hold && activePrompts.has(id)) {
        await new Promise((r) => (scriptRelease = r));
      }
      if (!activePrompts.has(id)) return;
      for (const u of script.endUpdates ?? []) {
        if (!activePrompts.has(id)) return;
        out({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: newResult.sessionId, update: u } });
        await new Promise((r) => setTimeout(r, 2));
      }
      if (activePrompts.delete(id)) out({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
      return;
    }
    for (const l of turn) {
      if (!activePrompts.has(id)) return;
      if (l.dir === '>>') {
        // Our answer to the permission prompt: wait for it.
        if (earlyAnswers > 0) earlyAnswers--;
        else await new Promise((resolve) => (waitingForAnswer = resolve));
        continue;
      }
      if (l.msg.id === promptId && !l.msg.method) out({ ...l.msg, id });
      else out(l.msg);
      await new Promise((r) => setTimeout(r, 2));
    }
    activePrompts.delete(id);
  } finally {
    resolveFirst();
    firstTurnDone = null;
  }
}

let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let i;
  while ((i = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, i).trim();
    buffer = buffer.slice(i + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (log) fs.appendFileSync(log, `${line}\n`);
    if (!msg.method) {
      const resolve = waitingForAnswer;
      waitingForAnswer = null;
      if (resolve) resolve();
      else earlyAnswers++;
      continue;
    }
    const reply = (body) => out({ jsonrpc: '2.0', id: msg.id, ...body });
    switch (msg.method) {
      case 'initialize':
        reply({ result: initResult });
        break;
      case 'session/new':
        if (process.env.FAKE_AGY_AUTH) reply({ error: { code: -32000, message: 'Authentication required' } });
        else reply({ result: newResult });
        break;
      case 'session/fork':
        if (process.env.FAKE_AGY_NO_FORK) reply({ error: { code: -32601, message: 'Method not found: session/fork' } });
        else reply({ result: { ...newResult, sessionId: `fork-of-${msg.params.sessionId}` } });
        break;
      case 'session/resume':
        if (process.env.FAKE_AGY_NO_RESUME) reply({ error: { code: -32601, message: 'Method not found: session/resume' } });
        else reply(reopened(msg.params));
        break;
      case 'session/load':
        if (!process.env.FAKE_AGY_RESUME_FAIL) {
          const update = (u) => out({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: msg.params.sessionId, update: u } });
          update({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'an old question' } });
          update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'an old answer' } });
        }
        reply(reopened(msg.params));
        break;
      case 'session/set_config_option': {
        const { configId, value } = msg.params ?? {};
        if (configId === 'model') {
          currentModel = value;
          const levels = THOUGHT_BY_MODEL[currentModel] ?? [];
          currentThought = levels.includes('high') ? 'high' : levels[0] ?? '';
          reply({ result: { configOptions: currentConfigOptions() } });
        } else if (configId === 'thought_level') {
          const levels = THOUGHT_BY_MODEL[currentModel] ?? [];
          if (!levels.includes(value)) {
            reply({ error: { code: -32602, message: `Thinking level "${value}" is not offered for model "${currentModel}"` } });
          } else {
            currentThought = value;
            reply({ result: { configOptions: currentConfigOptions() } });
          }
        } else {
          reply({ result: { configOptions: currentConfigOptions() } });
        }
        break;
      }
      case 'session/set_model':
      case 'session/set_mode':
        reply({ result: {} });
        break;
      case 'session/prompt':
        if (process.env.FAKE_AGY_OVERLOAD) {
          out({ jsonrpc: '2.0', id: msg.id, error: { code: 503, message: 'UNAVAILABLE: The model is overloaded. Please try again later.' } });
          break;
        }
        if (process.env.FAKE_AGY_QUOTA) {
          out({ jsonrpc: '2.0', id: msg.id, error: { code: 429, message: 'RESOURCE_EXHAUSTED: You have exhausted your Gemini quota. Your quota resets in 2h 5m.' } });
          break;
        }
        void playTurn(msg.id, msg.params);
        break;
      case 'session/cancel':
        if (scriptRelease) {
          const release = scriptRelease;
          scriptRelease = null;
          release();
        }
        for (const id of activePrompts) out({ jsonrpc: '2.0', id, result: { stopReason: 'cancelled' } });
        activePrompts.clear();
        break;
      default:
        if (msg.id !== undefined) reply({ error: { code: -32601, message: `Method not found: ${msg.method}` } });
    }
  }
});
process.stdin.on('end', () => process.exit(0));
