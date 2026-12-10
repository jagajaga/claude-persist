/**
 * Shared task board schema, instructions, tool execution, and Streamable HTTP
 * MCP handler.
 *
 * Claude runs the board in-process via boardTool.ts with a PreToolUse hook that
 * blocks any call carrying `agent_id` (every subagent). Antigravity (`agy`
 * 1.5.28) speaks to the board over loopback HTTP MCP without passing `agent_id`
 * in HTTP headers or JSON-RPC params, and session-level `mcpServers` / `_meta`
 * systemPrompt overlays do not give the HTTP endpoint per-caller identity — so
 * on Gemini, subagent write restraint is enforced via BOARD_INSTRUCTIONS.
 */
import http from 'node:http';
import { z } from 'zod';
import type { Board } from '@claude-persist/shared';
import { summary, type BoardUpdate } from './board.js';

export const BOARD_SERVER = 'taskboard';
export const BOARD_REFUSED = 'Only the main agent can write to the task board. Report your progress to the agent that started you instead.';

export const BOARD_INSTRUCTIONS = `The owner follows this chat on a phone through its task board: one note from you, the tasks with their stages, and the decisions waiting on them. Only you, the main agent, may write it. Sub-agents must never call "update" (and on Claude are refused), so don't ask them to — have them report progress back to you instead.

Keep a board when the work has three or more separate tasks, when you run sub-agents on several things, or when the owner asks. Small jobs don't need one.
- Update it when something the owner would want to know changes: a task is added, starts, moves to another stage, gets stuck or finishes. Not for every step. Put changes that happen together in one call. Everything you send replaces what was there; nothing is added to the end.
- Use plain, short words the owner would use. "line" says what is happening now. "note" is the overall picture in one or two sentences.
- Give each task its own stages: the real steps of that task, not one set for all. A feature may be Plan, Build, Review, Test, Live; a bug Reproduce, Find cause, Fix, Check; a document Outline, Draft, Review, Send. If the steps change, change the stages.
- working: being worked on now. waiting: not started, or waiting for something. stuck: can't go on without a new idea or a decision. done: finished, and you checked it yourself. A sub-agent finishing does not make a task done.
- The phone shows what is really running, from the runtime's own reports: agents, your background commands, and you. A task with none of them is shown as not running, whatever its status says. After each update you are told where the board and what is running disagree. Put that right at once.
- "now" is the task you yourself are on. Send it whenever you move to another task, and "" when you are on none.
- Start the description of each background command or watcher with the task it is for: [task:<id>]. For a job the session cannot see, such as a detached one or one on another machine, set "outside" to what and where it is, again each time you have checked that it still runs, and "" when it ends.
- Agents can be on several stages of a task at once. "stage" is only how far the task as a whole has come. Name the stage each agent is on, [task:<id>/<stage>], when you start it or give it work. To put right where one already at work is shown, use "agents" here: never message or interrupt an agent only for the board.
- Put [task:<id>/<stage>] on the first line of the prompt of every sub-agent that works on a task, and in messages that start an existing one working again. The owner then sees it under that task. Tag only work to start now, not work queued for later, and give such a message a short, clear summary: the owner sees it as what that agent is doing.
- For a choice only the owner can make, use "ask" with neutral options. The answer comes as a normal message from the owner. Act on it, then clear the decision. Never act on a decision before that message arrives.
- The board doesn't replace your replies in the chat. After a restart or a compaction, use "read" first, then correct anything out of date.`;

const stages = z.array(z.string()).describe('2 to 6 stage names in order, one or two words and at most 14 letters each. Needed for a new task.');

export const updateShape = {
  note: z.string().optional().describe('Replaces your note. Empty removes it.'),
  now: z.string().optional().describe('Id of the task you yourself are on. Empty when you are on none.'),
  tasks: z
    .array(
      z.object({
        id: z.string().describe('Short and permanent, such as "login-fix". An existing id changes that task; fields you leave out stay as they are.'),
        title: z.string().optional().describe('Needed for a new task.'),
        status: z.enum(['working', 'waiting', 'stuck', 'done']).optional(),
        stages: stages.optional(),
        stage: z.string().optional().describe('The stage it is at now, by name.'),
        line: z.string().optional().describe('What is happening now, in one short line.'),
        about: z.string().optional().describe('What the task is and why, in one or two sentences.'),
        outside: z.string().optional().describe('A job the session cannot see, what and where, as you have just checked. Empty when it has ended.'),
        stage_notes: z.record(z.string(), z.string()).optional().describe('A few words for a stage, by stage name.'),
      }),
    )
    .optional(),
  agents: z
    .array(z.object({ id: z.string(), task: z.string(), stage: z.string().optional() }))
    .optional()
    .describe('Puts running agents and commands on the task and stage they are on, by the ids you are told. Sends them nothing.'),
  remove_tasks: z.array(z.string()).optional().describe('Ids of tasks that are no longer wanted. Finished tasks are marked done, not removed.'),
  ask: z
    .array(
      z.object({
        id: z.string(),
        title: z.string().describe('The question.'),
        detail: z.string().optional().describe('What the owner needs to know to choose.'),
        options: z.array(z.string()).describe('2 to 4 short answers.'),
      }),
    )
    .optional(),
  clear_decisions: z.array(z.string()).optional().describe('Ids of decisions that are answered or no longer needed.'),
};

export const updateSchema = z.object(updateShape);
export const readSchema = z.object({});

export const UPDATE_TOOL_DESCRIPTION = "Change this chat's task board. Main agent only.";
export const READ_TOOL_DESCRIPTION = "Read this chat's task board as it is now.";

export const BOARD_MCP_TOOLS = [
  {
    name: 'update',
    description: UPDATE_TOOL_DESCRIPTION,
    inputSchema: z.toJSONSchema(updateSchema),
  },
  {
    name: 'read',
    description: READ_TOOL_DESCRIPTION,
    inputSchema: z.toJSONSchema(readSchema),
    annotations: { readOnlyHint: true },
  },
] as const;

/** Where one agent or command is, as the main agent says. */
export interface AgentPlace {
  id: string;
  task: string;
  stage?: string;
}

/** What the tool needs from the server: this chat's board. */
export interface BoardAccess {
  read(): Board | null;
  /** Throws the reason when the update does not make sense. */
  update(update: BoardUpdate): Board;
  /** Put agents and commands on the tasks and stages they are on. Throws the reason when one does not fit. */
  assign(places: AgentPlace[]): void;
  /** Where the board and what is really running disagree. */
  differences(board: Board): string[];
}

export type BoardToolAnswer = { content: Array<{ type: 'text'; text: string }>; isError?: boolean };
export const say = (text: string, isError = false): BoardToolAnswer => ({
  content: [{ type: 'text', text }],
  ...(isError ? { isError } : {}),
});

/** What the main agent needs to carry on; the change list is the phone's business. */
export function readout(board: Board | null, differences: string[] = []): string {
  if (!board) return 'The board is empty.';
  return JSON.stringify({
    note: board.note,
    now: board.now,
    ...(differences.length ? { disagrees_with_what_is_running: differences } : {}),
    updated: new Date(board.updatedAt).toISOString(),
    tasks: board.tasks.map((t) => ({
      id: t.id,
      title: t.title,
      status: t.status,
      stages: t.stages,
      stage: t.stages[t.stage],
      line: t.line,
      about: t.about,
      outside: t.outside,
      stage_notes: t.stageNotes,
    })),
    decisions: board.decisions.map((d) => ({ id: d.id, title: d.title, detail: d.detail, options: d.options, answer: d.answer })),
  });
}

/** Execute a validated board `update` (and/or agent placement) against `access`. */
export function applyBoardUpdate(access: BoardAccess, args: BoardUpdate & { agents?: AgentPlace[] }): BoardToolAnswer {
  try {
    const { agents, ...update } = args;
    const held = access.read();
    // Only placing agents changes nothing on the board itself.
    const board = held && agents?.length && Object.values(update).every((v) => v === undefined) ? held : access.update(update);
    if (agents?.length) {
      try {
        access.assign(agents);
      } catch (err) {
        return say(`The board is saved, but not where the agents are: ${err instanceof Error ? err.message : String(err)}.`, true);
      }
    }
    const wrong = access.differences(board);
    return say(
      `Saved. ${summary(board)}.` +
        (wrong.length ? ` The board and what is really running disagree; put this right now:\n- ${wrong.join('\n- ')}` : ' It matches what is running.'),
    );
  } catch (err) {
    return say(`Nothing was changed: ${err instanceof Error ? err.message : String(err)}.`, true);
  }
}

/** Execute a board `read` against `access`. */
export function applyBoardRead(access: BoardAccess): BoardToolAnswer {
  const board = access.read();
  return say(readout(board, board ? access.differences(board) : []));
}

const MCP_PREFIX = '/mcp/taskboard/';
const DEFAULT_PROTOCOL_VERSION = '2025-03-26';
const DEFAULT_MAX_PAYLOAD = 1024 * 1024;

function isLoopbackRequest(req: http.IncomingMessage): boolean {
  if (req.headers['x-forwarded-for'] || req.headers['x-forwarded-host'] || req.headers.forwarded) return false;
  const addr = req.socket?.remoteAddress;
  return !addr || addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

function sendJson(res: http.ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(text),
    ...headers,
  });
  res.end(text);
}

function formatZodIssues(err: z.ZodError): string {
  return err.issues.map((i) => `${i.path.join('.') || 'input'}: ${i.message}`).join('; ');
}

interface JsonRpcDispatchResult {
  response?: Record<string, unknown>;
  sessionId?: string;
}

/** Handle a single MCP JSON-RPC message against `access`. Returns no response for notifications. */
export function dispatchBoardMcpMessage(access: BoardAccess, raw: unknown, mcpSessionId: string): JsonRpcDispatchResult {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { response: { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } } };
  }
  const msg = raw as { jsonrpc?: unknown; id?: unknown; method?: unknown; params?: unknown };
  const id = typeof msg.id === 'string' || typeof msg.id === 'number' ? msg.id : undefined;
  if (typeof msg.method !== 'string') {
    if (id === undefined) return {};
    return { response: { jsonrpc: '2.0', id, error: { code: -32600, message: 'Invalid Request' } } };
  }
  if (id === undefined) {
    // Notifications (e.g. notifications/initialized, notifications/cancelled) expect no JSON-RPC reply.
    return {};
  }

  const params = msg.params && typeof msg.params === 'object' && !Array.isArray(msg.params)
    ? (msg.params as Record<string, unknown>)
    : {};

  switch (msg.method) {
    case 'initialize': {
      const protocolVersion = typeof params.protocolVersion === 'string' && params.protocolVersion ? params.protocolVersion : DEFAULT_PROTOCOL_VERSION;
      return {
        sessionId: mcpSessionId,
        response: {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion,
            capabilities: { tools: {} },
            serverInfo: { name: BOARD_SERVER, version: '1.0.0' },
            instructions: BOARD_INSTRUCTIONS,
          },
        },
      };
    }
    case 'ping':
      return { response: { jsonrpc: '2.0', id, result: {} } };
    case 'tools/list':
      return { response: { jsonrpc: '2.0', id, result: { tools: BOARD_MCP_TOOLS } } };
    case 'tools/call': {
      const toolName = params.name;
      const args = params.arguments ?? {};
      if (toolName === 'read') {
        const parsed = readSchema.safeParse(args);
        if (!parsed.success) {
          return { response: { jsonrpc: '2.0', id, result: say(`Invalid arguments: ${formatZodIssues(parsed.error)}.`, true) } };
        }
        return { response: { jsonrpc: '2.0', id, result: applyBoardRead(access) } };
      }
      if (toolName === 'update') {
        const parsed = updateSchema.safeParse(args);
        if (!parsed.success) {
          return { response: { jsonrpc: '2.0', id, result: say(`Nothing was changed: ${formatZodIssues(parsed.error)}.`, true) } };
        }
        return { response: { jsonrpc: '2.0', id, result: applyBoardUpdate(access, parsed.data) } };
      }
      return { response: { jsonrpc: '2.0', id, error: { code: -32602, message: `Unknown tool: ${String(toolName)}` } } };
    }
    default:
      return { response: { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${msg.method}` } } };
  }
}

/**
 * Serve Streamable HTTP MCP requests on `/mcp/taskboard/:sessionId`.
 * Returns `true` when the URL matched `/mcp/taskboard/...` and the response was handled.
 */
export function handleBoardMcpRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: string,
  accessForSession: (sessionId: string) => BoardAccess | null | undefined,
  maxPayloadBytes = DEFAULT_MAX_PAYLOAD,
): boolean {
  if (!url.startsWith(MCP_PREFIX)) return false;

  if (!isLoopbackRequest(req)) {
    sendJson(res, 403, { error: 'Forbidden' });
    return true;
  }

  const rawId = url.slice(MCP_PREFIX.length);
  if (!rawId || rawId.includes('/')) {
    sendJson(res, 404, { error: 'Not found' });
    return true;
  }
  let sessionId: string;
  try {
    sessionId = decodeURIComponent(rawId);
  } catch {
    sendJson(res, 400, { error: 'Invalid session id' });
    return true;
  }

  const access = accessForSession(sessionId);
  if (!access) {
    sendJson(res, 404, { error: 'Unknown session' });
    return true;
  }

  if (req.method === 'GET') {
    sendJson(res, 405, { jsonrpc: '2.0', id: null, error: { code: -32000, message: 'Method not allowed' } }, { allow: 'POST, DELETE' });
    return true;
  }
  if (req.method === 'DELETE') {
    res.writeHead(204, { 'cache-control': 'no-store' });
    res.end();
    return true;
  }
  if (req.method !== 'POST') {
    sendJson(res, 405, { error: 'Method not allowed' }, { allow: 'POST, GET, DELETE' });
    return true;
  }

  const chunks: Buffer[] = [];
  let size = 0;
  let aborted = false;
  req.on('data', (chunk: Buffer) => {
    if (aborted) return;
    size += chunk.length;
    if (size > maxPayloadBytes) {
      aborted = true;
      sendJson(res, 413, { jsonrpc: '2.0', id: null, error: { code: -32000, message: 'Request too large' } });
      req.destroy();
      return;
    }
    chunks.push(chunk);
  });
  req.on('end', () => {
    if (aborted || res.headersSent) return;
    let body: unknown;
    try {
      body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      sendJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      return;
    }

    const mcpSessionId = `${sessionId}-mcp`;
    if (Array.isArray(body)) {
      if (body.length === 0) {
        sendJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } });
        return;
      }
      const results = body.map((item) => dispatchBoardMcpMessage(access, item, mcpSessionId));
      const responses = results.flatMap((r) => (r.response ? [r.response] : []));
      const sessionHdr = results.find((r) => r.sessionId)?.sessionId;
      if (responses.length === 0) {
        res.writeHead(202, { 'cache-control': 'no-store' });
        res.end();
        return;
      }
      sendJson(res, 200, responses, sessionHdr ? { 'mcp-session-id': sessionHdr } : {});
      return;
    }

    const { response, sessionId: initSessionId } = dispatchBoardMcpMessage(access, body, mcpSessionId);
    if (!response) {
      res.writeHead(202, { 'cache-control': 'no-store' });
      res.end();
      return;
    }
    sendJson(res, 200, response, initSessionId ? { 'mcp-session-id': initSessionId } : {});
  });
  return true;
}
