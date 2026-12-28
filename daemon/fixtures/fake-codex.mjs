#!/usr/bin/env node
// A stand-in for `codex app-server` in tests, so no test ever reaches OpenAI.
//
// It speaks the app-server's JSON-RPC as codex-cli 0.179.0 was seen to: answers
// carry no "jsonrpc" field, initialize answers with userAgent/codexHome,
// thread/start|resume|fork answer { thread, model, ... }, a turn is announced
// by turn/started and closed by turn/completed, and an unknown thread is
// refused with -32600 "no rollout found for thread id <id>". The item shapes
// follow the generated protocol types (v2/ThreadItem.ts and friends).
//
// A turn runs a script: reasoning, a command that asks for approval, a file
// change that asks for approval, a plan update, then the answer, its token
// usage, a thread name and the account's usage windows.
//
// Knobs, by environment:
//   FAKE_CODEX_LOG          append every message we receive, one JSON per line
//   FAKE_CODEX_ENV_LOG      write CODEX_HOME and CLAUDE_PERSIST_SESSION it started with to this file
//   FAKE_CODEX_RESUME_FAIL  thread/resume is refused (no rollout)
//   FAKE_CODEX_WRITER_BUSY  thread/resume is refused this many times: another app-server still writes the thread
//   FAKE_CODEX_FORK_FAIL    thread/fork is refused
//   FAKE_CODEX_HANG         a turn streams one delta, then waits to be interrupted
//   FAKE_CODEX_SIMPLE       a turn only answers (no tools, no approvals)
//   FAKE_CODEX_LIMIT        a turn fails: usageLimitExceeded, the window full and resetting in an hour
//   FAKE_CODEX_AUTH         a turn fails: 401 Unauthorized, as an expired ChatGPT login does
//   FAKE_CODEX_OVERLOAD     a turn fails: serverOverloaded
//   FAKE_CODEX_CRASH        exit at once, as a launch that fails does
//   FAKE_CODEX_QUESTION     a turn asks the person a question (item/tool/requestUserInput) first
//   FAKE_CODEX_SUBAGENT     a turn spawns a subagent (collabAgentToolCall), whose own thread
//                           runs a command and answers, then waits for it, as codex-cli 0.179.0
//                           was seen to (the child's first items can come before its spawn call
//                           completes). "late": the turn ends first and the subagent finishes
//                           FAKE_CODEX_LATE_MS (400) later.
//   FAKE_CODEX_ELICIT       a turn calls an MCP tool: Codex asks to run it (an elicitation with no
//                           fields), then the server's form (fields of every kind), as recorded
//   FAKE_CODEX_WORK         a folder: a turn streams a tick every 50 ms until <folder>/finish-<text of
//                           the message> exists, and each file call-<name>.json put there is sent to the
//                           thread's MCP server of that name, the answer written to answer-<name>.json.
//                           Threads are remembered there, as Codex does on disk.
//   FAKE_CODEX_REPLAY       a turn replays the real recorded one (codex-app-server-recording.jsonl:
//                           gpt-5.6-luna listing a folder, writing hello.txt and touching a file
//                           outside the workspace, both asked for), waiting for our answers
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

if (process.env.FAKE_CODEX_CRASH) {
  process.stderr.write('codex: failed to start\n');
  process.exit(1);
}
if (process.env.FAKE_CODEX_ENV_LOG) {
  fs.writeFileSync(
    process.env.FAKE_CODEX_ENV_LOG,
    JSON.stringify({
      CODEX_HOME: process.env.CODEX_HOME ?? null,
      CODEX_SQLITE_HOME: process.env.CODEX_SQLITE_HOME ?? null,
      CLAUDE_PERSIST_SESSION: process.env.CLAUDE_PERSIST_SESSION ?? null,
    }),
  );
}

const log = process.env.FAKE_CODEX_LOG;
let writerBusy = Number(process.env.FAKE_CODEX_WRITER_BUSY ?? 0);
const out = (m) => process.stdout.write(`${JSON.stringify(m)}\n`);
const notify = (method, params) => out({ method, params: { ...params }, emittedAtMs: Date.now() });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let seq = 0;
const uuid = () => `01a28df7-${(++seq).toString(16).padStart(4, '0')}-7000-8000-${Date.now().toString(16).padStart(12, '0').slice(-12)}`;

/** Threads this server knows, by id: the ids it made, plus any "on disk" (named KNOWN_THREAD). */
const threads = new Map();
const KNOWN_THREAD = '01a28df6-d5e4-74d2-96c5-a69650c46e1d';
threads.set(KNOWN_THREAD, { id: KNOWN_THREAD, named: false });

let nextServerId = 0;
const waiting = new Map();
/** Ask the client something; resolves to its answer. */
function ask(method, params) {
  const id = nextServerId++;
  return new Promise((resolve) => {
    waiting.set(id, resolve);
    out({ id, method, params });
  });
}

let active = null; // { threadId, turnId, interrupt(): void }

function thread(id, extra = {}) {
  return {
    id,
    sessionId: id,
    forkedFromId: null,
    parentThreadId: null,
    preview: '',
    ephemeral: false,
    modelProvider: 'openai',
    model: 'gpt-6.3-astra',
    reasoningEffort: null,
    createdAt: 1797678093,
    updatedAt: 1797678093,
    status: { type: 'idle' },
    path: null,
    cwd: '/tmp',
    cliVersion: '0.179.0',
    source: 'vscode',
    name: null,
    turns: [],
    ...extra,
  };
}

function threadAnswer(t, params) {
  return {
    thread: t,
    model: params.model ?? 'gpt-6.3-astra',
    modelProvider: 'openai',
    serviceTier: null,
    disabledPluginIds: [],
    cwd: params.cwd ?? '/tmp',
    instructionSources: [],
    approvalPolicy: params.approvalPolicy ?? 'on-request',
    approvalsReviewer: 'user',
    sandbox: { type: 'workspaceWrite', writableRoots: [], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false },
    reasoningEffort: null,
  };
}

function turnObj(id, status, error = null) {
  return { id, clientTurnId: null, rootTurnId: id, items: [], itemsView: 'notLoaded', status, error, startedAt: 1797678109, completedAt: status === 'inProgress' ? null : 1797678110, durationMs: status === 'inProgress' ? null : 1000 };
}

const started = (threadId, turnId, item) => notify('item/started', { item: { ...item, startedAtMs: Date.now(), completedAtMs: null }, threadId, turnId, startedAtMs: Date.now() });
const completed = (threadId, turnId, item) =>
  notify('item/completed', { item: { ...item, startedAtMs: Date.now(), completedAtMs: Date.now() }, threadId, turnId, completedAtMs: Date.now() });

async function runTurn(threadId, turnId, input, cwd) {
  let interrupted = false;
  let wake = () => undefined;
  active = {
    threadId,
    turnId,
    interrupt: () => {
      interrupted = true;
      wake();
    },
  };
  const end = (status, error = null) => {
    active = null;
    notify('thread/status/changed', { threadId, status: { type: 'idle' } });
    notify('turn/completed', { threadId, turn: turnObj(turnId, status, error) });
  };
  notify('thread/status/changed', { threadId, status: { type: 'active', activeFlags: [] } });
  notify('turn/started', { threadId, turn: turnObj(turnId, 'inProgress') });
  const userId = uuid();
  started(threadId, turnId, { type: 'userMessage', id: userId, clientId: null, content: input });
  completed(threadId, turnId, { type: 'userMessage', id: userId, clientId: null, content: input });

  if (process.env.FAKE_CODEX_LIMIT) {
    const resetsAt = Math.floor(Date.now() / 1000) + 3600;
    notify('account/rateLimits/updated', {
      rateLimits: { limitId: 'codex', limitName: null, primary: { usedPercent: 100, windowDurationMins: 300, resetsAt }, secondary: { usedPercent: 40, windowDurationMins: 10080, resetsAt: resetsAt + 86400 }, credits: null, planType: 'plus', rateLimitReachedType: null },
    });
    notify('error', { error: { message: "You've hit your usage limit.", codexErrorInfo: 'usageLimitExceeded', additionalDetails: null }, willRetry: false, threadId, turnId });
    return end('failed', { message: "You've hit your usage limit. Upgrade to Pro or try again later.", codexErrorInfo: 'usageLimitExceeded', additionalDetails: null });
  }
  if (process.env.FAKE_CODEX_AUTH) {
    return end('failed', {
      message: 'unexpected status 401 Unauthorized: Missing bearer or basic authentication in header, url: https://api.openai.com/v1/responses',
      codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 401 } },
      additionalDetails: null,
    });
  }
  if (process.env.FAKE_CODEX_OVERLOAD) {
    return end('failed', { message: 'The server is overloaded. Please try again later.', codexErrorInfo: 'serverOverloaded', additionalDetails: null });
  }

  const msgId = uuid();
  if (process.env.FAKE_CODEX_HANG) {
    started(threadId, turnId, { type: 'agentMessage', id: msgId, text: '', phase: null });
    notify('item/agentMessage/delta', { threadId, turnId, itemId: msgId, delta: 'Working' });
    await new Promise((r) => {
      wake = r;
      if (interrupted) r();
    });
    return end('interrupted');
  }

  if (process.env.FAKE_CODEX_WORK) {
    const dir = process.env.FAKE_CODEX_WORK;
    const said = (input.find((i) => i.type === 'text')?.text ?? '').trim().split('\n').at(-1);
    fs.appendFileSync(path.join(dir, 'turns'), `${process.pid} ${said}\n`);
    started(threadId, turnId, { type: 'agentMessage', id: msgId, text: '', phase: null });
    let ticks = 0;
    const servers = threads.get(threadId)?.servers ?? {};
    while (!interrupted && !fs.existsSync(path.join(dir, `finish-${said}`))) {
      notify('item/agentMessage/delta', { threadId, turnId, itemId: msgId, delta: `tick${ticks++} ` });
      // `ask` there: it asks to run `touch <its content>`, and writes the answer to `answered`.
      const asked = path.join(dir, 'ask');
      if (fs.existsSync(asked)) {
        const command = `touch ${fs.readFileSync(asked, 'utf8').trim()}`;
        fs.unlinkSync(asked);
        const item = { type: 'commandExecution', id: uuid(), command, cwd, source: 'agent', status: 'inProgress', commandActions: [{ type: 'unknown', command }], aggregatedOutput: null, exitCode: null, durationMs: null };
        started(threadId, turnId, item);
        void ask('item/commandExecution/requestApproval', { kind: 'command', threadId, turnId, itemId: item.id, command, cwd, commandActions: item.commandActions }).then((a) => {
          fs.writeFileSync(path.join(dir, 'answered'), a?.decision === 'accept' ? 'allow' : 'deny');
          completed(threadId, turnId, { ...item, status: 'completed', aggregatedOutput: 'ok', exitCode: 0 });
        });
      }
      for (const name of Object.keys(servers)) {
        const file = path.join(dir, `call-${name}.json`);
        if (!fs.existsSync(file)) continue;
        const body = fs.readFileSync(file, 'utf8');
        fs.unlinkSync(file);
        void fetch(servers[name].url, { method: 'POST', headers: { 'content-type': 'application/json' }, body })
          .then((r) => r.text(), (err) => `failed: ${err}`)
          .then((text) => fs.writeFileSync(path.join(dir, `answer-${name}.json`), text));
      }
      await sleep(50);
    }
    if (interrupted) return end('interrupted');
    completed(threadId, turnId, { type: 'agentMessage', id: msgId, text: `Done with ${said}.`, phase: 'final_answer' });
    return end('completed');
  }

  if (process.env.FAKE_CODEX_SUBAGENT) {
    const late = process.env.FAKE_CODEX_SUBAGENT === 'late';
    const child = uuid();
    const childTurn = uuid();
    const spawnId = `exec-${uuid()}`;
    const prompt = '[task:sub/Build] Run echo sub-ok\nand report the output.';
    const spawn = { type: 'collabAgentToolCall', id: spawnId, tool: 'spawnAgent', status: 'inProgress', senderThreadId: threadId, receiverThreadIds: [], prompt, model: '', reasoningEffort: 'medium', agentsStates: {} };
    const path = process.env.FAKE_CODEX_AGENT_PATH;
    const activity = { type: 'subAgentActivity', id: spawnId, kind: 'started', agentThreadId: child, agentPath: path, model: null, reasoningEffort: null };
    if (!path) started(threadId, turnId, spawn);
    // The child's thread is up before the spawn call says whose it is.
    notify('thread/status/changed', { threadId: child, status: { type: 'active', activeFlags: [] } });
    notify('turn/started', { threadId: child, turn: { ...turnObj(childTurn, 'inProgress'), rootTurnId: turnId } });
    const reason = uuid();
    completed(child, childTurn, { type: 'reasoning', id: reason, summary: ['Running the command'], content: [] });
    if (path) {
      started(threadId, turnId, activity);
      completed(threadId, turnId, activity);
    } else completed(threadId, turnId, { ...spawn, status: 'completed', receiverThreadIds: [child], model: 'gpt-5.6-luna', reasoningEffort: 'low', agentsStates: { [child]: { status: 'pendingInit', message: null } } });
    const cmdId = `exec-${uuid()}`;
    const cmd = { type: 'commandExecution', id: cmdId, pluginId: null, scriptPath: null, command: "/bin/bash -lc 'echo sub-ok'", cwd, processId: '1', source: 'unifiedExecStartup', status: 'inProgress', commandActions: [{ type: 'unknown', command: 'echo sub-ok' }], aggregatedOutput: null, exitCode: null, durationMs: null };
    started(child, childTurn, cmd);
    notify('item/agentMessage/delta', { threadId: child, turnId: childTurn, itemId: 'x', delta: 'never streamed' });
    completed(child, childTurn, { ...cmd, status: 'completed', aggregatedOutput: 'sub-ok\n', exitCode: 0, durationMs: 0 });
    const childMsg = uuid();
    const finishChild = () => {
      completed(child, childTurn, { type: 'agentMessage', id: childMsg, text: 'sub-ok', phase: 'final_answer' });
      notify('thread/tokenUsage/updated', { threadId: child, turnId: childTurn, tokenUsage: { total: { totalTokens: 50, inputTokens: 40, cachedInputTokens: 0, outputTokens: 10 }, last: { totalTokens: 50, inputTokens: 40, cachedInputTokens: 0, outputTokens: 10 }, modelContextWindow: 999 } });
      notify('turn/completed', { threadId: child, turn: turnObj(childTurn, 'completed') });
    };
    if (late) {
      started(threadId, turnId, { type: 'agentMessage', id: msgId, text: '', phase: null });
      completed(threadId, turnId, { type: 'agentMessage', id: msgId, text: 'Started a helper.', phase: 'final_answer' });
      end('completed');
      await sleep(Number(process.env.FAKE_CODEX_LATE_MS ?? 400));
      finishChild();
      return;
    }
    if (path) {
      finishChild();
      completed(threadId, turnId, { ...activity, id: uuid(), kind: 'completed' });
      return end('completed');
    }
    const waitId = `exec-${uuid()}`;
    const wait = { type: 'collabAgentToolCall', id: waitId, tool: 'wait', status: 'inProgress', senderThreadId: threadId, receiverThreadIds: [child], prompt: null, model: null, reasoningEffort: null, agentsStates: {} };
    started(threadId, turnId, wait);
    finishChild();
    completed(threadId, turnId, { ...wait, status: 'completed', agentsStates: { [child]: { status: 'completed', message: 'sub-ok' } } });
    started(threadId, turnId, { type: 'agentMessage', id: msgId, text: '', phase: null });
    completed(threadId, turnId, { type: 'agentMessage', id: msgId, text: 'The subagent said sub-ok.', phase: 'final_answer' });
    return end('completed');
  }

  if (process.env.FAKE_CODEX_ELICIT) {
    // As recorded from codex-cli 0.179.0 calling a stdio MCP server's tool that asks for a form.
    const mcpId = `call_${uuid()}`;
    const call = { type: 'mcpToolCall', id: mcpId, server: 'formy', environmentId: null, tool: 'order_pizza', status: 'inProgress', arguments: {}, appContext: null, mcpAppUi: null, pluginId: null, readOnlyHint: null, result: null, error: null, durationMs: null };
    started(threadId, turnId, call);
    const allowed = await ask('mcpServer/elicitation/request', {
      threadId, turnId, serverName: 'formy', environmentId: null, mode: 'form',
      _meta: { codex_approval_kind: 'mcp_tool_call', persist: ['session', 'always'], tool_name: 'order_pizza', tool_description: 'Order a pizza.', tool_params: {}, tool_params_display: [] },
      message: 'Allow the formy MCP server to run tool "order_pizza"?',
      requestedSchema: { type: 'object', properties: {} },
    });
    let answer = { action: 'decline' };
    if (allowed?.action === 'accept') {
      answer = await ask('mcpServer/elicitation/request', {
        threadId, turnId, serverName: 'formy', environmentId: null, mode: 'form', _meta: null,
        message: 'Your pizza order',
        requestedSchema: {
          type: 'object',
          properties: {
            extraCheese: { type: 'boolean', title: 'Extra cheese' },
            note: { type: 'string', title: 'Note' },
            size: { type: 'string', title: 'Size', enum: ['s', 'm', 'l'], enumNames: ['Small', 'Medium', 'Large'] },
            slices: { type: 'integer', title: 'Slices' },
            toppings: { type: 'array', title: 'Toppings', items: { anyOf: [{ const: 'ham', title: 'Ham' }, { const: 'olive', title: 'Olives' }] } },
          },
          required: ['size', 'slices', 'extraCheese'],
        },
      });
    }
    if (interrupted) return end('interrupted');
    const text = `Form answer: ${JSON.stringify(answer)}`;
    completed(threadId, turnId, { ...call, status: 'completed', result: { content: [{ type: 'text', text }], structuredContent: null }, durationMs: 5 });
    started(threadId, turnId, { type: 'agentMessage', id: msgId, text: '', phase: null });
    completed(threadId, turnId, { type: 'agentMessage', id: msgId, text, phase: 'final_answer' });
    return end('completed');
  }

  if (process.env.FAKE_CODEX_QUESTION) {
    const itemId = uuid();
    const answer = await ask('item/tool/requestUserInput', {
      threadId,
      turnId,
      itemId,
      isBlocking: true,
      autoResolutionMs: null,
      questions: [{ id: 'q1', header: 'Language', question: 'Which language?', isOther: false, isSecret: false, options: [{ label: 'Rust', description: '' }, { label: 'Go', description: '' }] }],
    });
    const picked = answer?.answers?.q1?.answers?.[0] ?? 'nothing';
    started(threadId, turnId, { type: 'agentMessage', id: msgId, text: '', phase: null });
    completed(threadId, turnId, { type: 'agentMessage', id: msgId, text: `You picked ${picked}.`, phase: null });
    return end('completed');
  }

  if (!process.env.FAKE_CODEX_SIMPLE) {
    // Reasoning, as a summary streamed in parts.
    const reasonId = uuid();
    started(threadId, turnId, { type: 'reasoning', id: reasonId, summary: [], content: [] });
    notify('item/reasoning/summaryTextDelta', { threadId, turnId, itemId: reasonId, delta: '**Planning the file**', summaryIndex: 0 });
    notify('item/reasoning/summaryTextDelta', { threadId, turnId, itemId: reasonId, delta: ' then listing it', summaryIndex: 0 });
    completed(threadId, turnId, { type: 'reasoning', id: reasonId, summary: ['**Planning the file** then listing it'], content: [] });

    // A command outside the sandbox: asked for.
    const cmdId = uuid();
    const command = "/bin/bash -lc 'ls -la'";
    // FAKE_CODEX_READS: Codex parsed it as a listing, as it does a real 'ls'.
    const commandActions = process.env.FAKE_CODEX_READS ? [{ type: 'listFiles', command: 'ls -la', path: null }] : [{ type: 'unknown', command: 'ls -la' }];
    const cmd = { type: 'commandExecution', id: cmdId, pluginId: null, scriptPath: null, command, cwd, processId: null, source: 'agent', status: 'inProgress', commandActions, aggregatedOutput: null, exitCode: null, durationMs: null };
    started(threadId, turnId, cmd);
    const cmdAnswer = await ask('item/commandExecution/requestApproval', {
      kind: 'command',
      threadId,
      turnId,
      itemId: cmdId,
      startedAtMs: Date.now(),
      approvalId: null,
      environmentId: null,
      reason: 'Needs to read outside the workspace',
      command,
      cwd,
      commandActions,
    });
    if (interrupted) return end('interrupted');
    if (cmdAnswer?.decision === 'accept') {
      notify('item/commandExecution/outputDelta', { threadId, turnId, itemId: cmdId, delta: 'total 0\nhello.txt\n' });
      completed(threadId, turnId, { ...cmd, status: 'completed', aggregatedOutput: 'total 0\nhello.txt\n', exitCode: 0, durationMs: 12 });
    } else {
      completed(threadId, turnId, { ...cmd, status: 'declined' });
    }

    // A file change: asked for.
    const fileId = uuid();
    const change = {
      type: 'fileChange',
      id: fileId,
      status: 'inProgress',
      changes: [
        { path: `${cwd}/hello.txt`, kind: { type: 'add' }, diff: 'hi\n' },
        { path: `${cwd}/notes.md`, kind: { type: 'update', move_path: null }, diff: '@@ -1,2 +1,2 @@\n # Notes\n-old line\n+new line\n' },
      ],
    };
    started(threadId, turnId, change);
    const fileAnswer = await ask('item/fileChange/requestApproval', { threadId, turnId, itemId: fileId, startedAtMs: Date.now(), reason: null, grantRoot: null });
    if (interrupted) return end('interrupted');
    completed(threadId, turnId, { ...change, status: fileAnswer?.decision === 'accept' ? 'completed' : 'declined' });

    notify('turn/plan/updated', {
      threadId,
      turnId,
      explanation: null,
      plan: [
        { step: 'Create hello.txt', status: 'completed' },
        { step: 'List the folder', status: 'inProgress' },
      ],
    });
  }

  started(threadId, turnId, { type: 'agentMessage', id: msgId, text: '', phase: null });
  for (const delta of ['The folder ', 'has hello.txt.']) notify('item/agentMessage/delta', { threadId, turnId, itemId: msgId, delta });
  completed(threadId, turnId, { type: 'agentMessage', id: msgId, text: 'The folder has hello.txt.', phase: 'final_answer' });

  notify('thread/tokenUsage/updated', {
    threadId,
    turnId,
    tokenUsage: {
      total: { totalTokens: 12000, inputTokens: 11000, cachedInputTokens: 8000, cacheWriteInputTokens: 0, outputTokens: 1000, reasoningOutputTokens: 200 },
      last: { totalTokens: 9860, inputTokens: 9500, cachedInputTokens: 8000, cacheWriteInputTokens: 0, outputTokens: 360, reasoningOutputTokens: 100 },
      modelContextWindow: 272000,
    },
  });
  const t = threads.get(threadId);
  if (t && !t.named) {
    t.named = true;
    notify('thread/name/updated', { threadId, threadName: 'Create And List File' });
  }
  notify('account/rateLimits/updated', {
    rateLimits: { limitId: 'codex', limitName: null, primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: 1797690000 }, secondary: null, credits: null, planType: 'plus', rateLimitReachedType: null },
  });
  await sleep(5);
  end('completed');
}

/** The real turn as recorded: everything Codex sent after our turn/start, up to its turn/completed. */
function recordedTurn() {
  const lines = fs
    .readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'codex-app-server-recording.jsonl'), 'utf8')
    .split('\n')
    .filter((l) => l.trim())
    .map((l) => ({ dir: l.slice(0, 2), msg: JSON.parse(l.slice(3)) }));
  const startAt = lines.findIndex((l) => l.dir === '>>' && l.msg.method === 'turn/start');
  const startId = lines[startAt].msg.id;
  const answer = lines.findIndex((l, i) => i > startAt && l.dir === '<<' && l.msg.id === startId && !l.msg.method);
  const turnId = lines[answer].msg.result.turn.id;
  const threadId = lines[startAt].msg.params.threadId;
  const out = [];
  for (const l of lines.slice(answer + 1)) {
    if (l.dir !== '<<') continue;
    out.push(l.msg);
    if (l.msg.method === 'turn/completed') break;
  }
  return { threadId, turnId, messages: out };
}

async function replayTurn(threadId, turnId) {
  const rec = recordedTurn();
  const swap = (m) => JSON.parse(JSON.stringify(m).split(rec.threadId).join(threadId).split(rec.turnId).join(turnId));
  active = { threadId, turnId, interrupt: () => undefined };
  for (const raw of rec.messages) {
    const m = swap(raw);
    if (m.method && m.id !== undefined) {
      await ask(m.method, m.params);
      continue;
    }
    if (m.method === 'turn/completed') active = null;
    out(m);
    await sleep(1);
  }
}

async function runCompaction(threadId) {
  const turnId = uuid();
  notify('turn/started', { threadId, turn: turnObj(turnId, 'inProgress') });
  const id = uuid();
  started(threadId, turnId, { type: 'contextCompaction', id });
  completed(threadId, turnId, { type: 'contextCompaction', id });
  notify('thread/compacted', { threadId, turnId });
  notify('turn/completed', { threadId, turn: turnObj(turnId, 'completed') });
}

const MODELS = {
  data: [
    {
      id: 'gpt-6.3-astra',
      model: 'gpt-6.3-astra',
      displayName: 'GPT-6.3-Astra',
      description: 'Our most capable and intuitive model.',
      hidden: false,
      supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'].map((reasoningEffort) => ({ reasoningEffort, description: '' })),
      defaultReasoningEffort: 'low',
      isDefault: true,
    },
    {
      id: 'gpt-6.2-sol',
      model: 'gpt-6.2-sol',
      displayName: 'GPT-6.2-Sol',
      description: 'Fast, go-to model for coding and everyday work.',
      hidden: false,
      supportedReasoningEfforts: ['low', 'medium', 'high'].map((reasoningEffort) => ({ reasoningEffort, description: '' })),
      defaultReasoningEffort: 'medium',
      isDefault: false,
    },
    { id: 'internal-hidden', model: 'internal-hidden', displayName: 'Hidden', hidden: true, supportedReasoningEfforts: [], defaultReasoningEffort: 'low', isDefault: false },
  ],
  nextCursor: null,
};

async function handle(msg) {
  if (log) fs.appendFileSync(log, `${JSON.stringify(msg)}\n`);
  if (msg.id !== undefined && !msg.method) {
    const resolve = waiting.get(msg.id);
    waiting.delete(msg.id);
    resolve?.(msg.result);
    return;
  }
  const { id, method, params = {} } = msg;
  const reply = (result) => out({ id, result });
  const refuse = (message, code = -32600) => out({ error: { code, message }, id });
  switch (method) {
    case 'initialize':
      return reply({ userAgent: 'claude_persist/0.179.0', codexHome: process.env.CODEX_HOME ?? '/home/test/.codex', platformFamily: 'unix', platformOs: 'linux' });
    case 'initialized':
      return;
    case 'model/list':
      return reply(MODELS);
    case 'thread/start': {
      const t = { id: uuid(), named: false, servers: params.config?.mcp_servers ?? {} };
      threads.set(t.id, t);
      if (process.env.FAKE_CODEX_WORK) fs.appendFileSync(path.join(process.env.FAKE_CODEX_WORK, 'threads'), `${t.id}\n`);
      reply(threadAnswer(thread(t.id, { cwd: params.cwd }), params));
      notify('thread/started', { thread: thread(t.id) });
      notify('mcpServer/startupStatus/updated', { threadId: null, name: 'taskboard', environmentId: null, status: 'ready', error: null, failureReason: null });
      return;
    }
    case 'thread/resume': {
      if (writerBusy > 0) {
        writerBusy--;
        return refuse(`thread ${params.threadId} already has an active writer`);
      }
      const kept = process.env.FAKE_CODEX_WORK && path.join(process.env.FAKE_CODEX_WORK, 'threads');
      if (kept && fs.existsSync(kept) && fs.readFileSync(kept, 'utf8').includes(params.threadId)) threads.set(params.threadId, { id: params.threadId, named: true, servers: params.config?.mcp_servers ?? {} });
      if (process.env.FAKE_CODEX_RESUME_FAIL || !threads.has(params.threadId)) return refuse(`no rollout found for thread id ${params.threadId}`);
      return reply(threadAnswer(thread(params.threadId), params));
    }
    case 'thread/fork': {
      if (process.env.FAKE_CODEX_FORK_FAIL || !threads.has(params.threadId)) return refuse(`no rollout found for thread id ${params.threadId}`);
      const t = { id: uuid(), named: true };
      threads.set(t.id, t);
      reply(threadAnswer(thread(t.id, { forkedFromId: params.threadId }), params));
      notify('thread/started', { thread: thread(t.id, { forkedFromId: params.threadId }) });
      return;
    }
    case 'turn/start': {
      if (!threads.has(params.threadId)) return refuse(`thread not found: ${params.threadId}`);

      const turnId = uuid();
      reply({ turn: turnObj(turnId, 'inProgress') });
      if (process.env.FAKE_CODEX_REPLAY) void replayTurn(params.threadId, turnId);
      else void runTurn(params.threadId, turnId, params.input, process.cwd());
      return;
    }
    case 'turn/steer': {
      if (!active || active.turnId !== params.expectedTurnId) return refuse('no active turn to steer');
      return reply({ turnId: active.turnId });
    }
    case 'turn/interrupt': {
      reply({});
      if (active && active.turnId === params.turnId) active.interrupt();
      return;
    }
    case 'thread/compact/start':
      reply({});
      void runCompaction(params.threadId);
      return;
    default:
      if (id !== undefined) refuse(`unknown method ${method}`, -32601);
  }
}

let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let nl;
  while ((nl = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, nl).trim();
    buffer = buffer.slice(nl + 1);
    if (line) void handle(JSON.parse(line));
  }
});
process.stdin.on('end', () => process.exit(0));
