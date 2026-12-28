// Runs a chat's turns on Google's Antigravity CLI (`agy acp`).
//
// The chat itself -- its event log, permissions, status, parking for restarts
// -- stays in DaemonSession. This is only the seam where a Claude chat would
// have its SDK query: one long-lived agy process per active Gemini chat,
// started on the first message in the chat's folder, its ACP session resumed
// from meta.geminiSessionId, and what agy streams turned into the same
// ChatEvents a Claude turn produces.
import { asClaudeTool } from './geminiTools.js';
import type { ChatEvent, EffortLevel, EngineModel } from '@claude-persist/shared';
import type { SessionMeta } from './registry.js';
import { AcpConnection, AcpError, type AcpCommand, type AcpProcess } from './acp.js';
import { fieldsOf, setFields, type EngineProcess } from './engines.js';
import { BOARD_INSTRUCTIONS, BOARD_SERVER } from './boardMcp.js';
import { MAC_SERVER, macAllows } from './macMcp.js';
import { GEMINI_EFFORT_ORDER, groupGeminiModels, splitGeminiModelId } from './gemini.js';

/** A Gemini chat nobody has written to for this long gives its agy process back. */
export const GEMINI_IDLE_MS = 20 * 60_000;

/** One ACP content block of a prompt. */
export type AcpBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; mimeType: string; data: string };

/** How a turn on agy ended, for the session to record. */
export interface GeminiTurnEnd {
  stopReason: string;
  /** The last thing the model said this turn, for the result's summary. */
  text: string;
  /** Context in use after the turn (agy's last usage_update). */
  contextTokens?: number;
  contextWindow?: number;
  /** Tokens this turn consumed, not counting cached reads. */
  turnTokens?: number;
}

/** One live subagent or command reported by an Antigravity tool call. */
export interface GeminiToolActivityItem {
  id: string;
  kind: 'agent' | 'command';
  description: string;
  /** Text carrying any `[task:<id>/<stage>]` placement tag. */
  prompt?: string;
  /** The call that started this agent: its events are kept under it, for the phone to open. */
  call?: string;
}

export type GeminiToolActivity =
  | { state: 'running'; callId: string; items: GeminiToolActivityItem[] }
  | { state: 'ended'; callId: string; itemIds: string[] };

/** What the runner needs from the chat it runs. */
export interface GeminiHost {
  readonly meta: SessionMeta;
  workingDirectory(): string;
  /** Loopback HTTP MCP URL for this session's task board, when the gateway is listening. */
  boardMcpUrl?(): string | undefined;
  /** Where this chat reaches the owner's Mac. */
  macMcpUrl?(): string | undefined;
  append(event: ChatEvent): void;
  delta(text: string): void;
  thinkingDelta(text: string): void;
  metaChanged(): void;
  /** Antigravity named the conversation. */
  retitle(title: string): void;
  /** May this tool run? Asks the person unless the chat's permissions say. */
  askPermission(toolName: string, input: Record<string, unknown>): Promise<boolean>;
  /** Anything still waiting for an answer is moot: answer it no. */
  cancelPermissions(): void;
  /** Starts agy where it outlives this daemon; without it, as a child of this one. */
  startEngine?(command: AcpCommand, cwd: string, env: NodeJS.ProcessEnv): EngineProcess;
  /** Agy said something: the turn is alive (for the stall watchdog and `busy`). */
  touch(): void;
  /** A subagent, swarm, or command started/updated or finished. */
  tokens?(usage: Record<string, unknown>, id?: string): void;
  toolActivity?(update: GeminiToolActivity): void;
  /** All live Gemini tool activities ended (turn ended, stopped, or agy exited). */
  toolsCleared?(): void;
  /**
   * Agy's own conversation could not be reopened (or, for a fork, branched);
   * a new one is starting.
   */
  contextLost(previousId: string, why: 'reopen' | 'fork'): void;
  turnEnded(end: GeminiTurnEnd): void;
  /** `opening`: agy failed before a session was up, so the model never saw the message. */
  turnFailed(message: string, opts?: { opening?: boolean }): void;
  models?(models: EngineModel[]): void;
  log(message: string): void;
}

/** ACP's permission modes, from this chat's. Bypass runs as default: the runner answers its prompts itself. */
export function acpMode(mode: SessionMeta['permissionMode']): string {
  switch (mode) {
    case 'acceptEdits':
      return 'accept-edits';
    case 'plan':
      return 'plan';
    default:
      return 'default';
  }
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' ? v : undefined;
}

function obj(v: unknown): Record<string, unknown> | undefined {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}\n… [truncated]` : text;
}

function asEffort(v: unknown): EffortLevel | undefined {
  if (typeof v !== 'string') return undefined;
  const lower = v.toLowerCase() as EffortLevel;
  return GEMINI_EFFORT_ORDER.includes(lower) ? lower : undefined;
}

/** The grouped Gemini models in a session/new or session/resume answer. */
export function modelsOf(result: Record<string, unknown> | undefined): EngineModel[] {
  const list = obj(result?.models)?.availableModels;
  if (Array.isArray(list)) {
    const raw = list
      .map((m) => obj(m))
      .filter((m): m is Record<string, unknown> => !!m && typeof m.modelId === 'string')
      .map((m) => ({ value: m.modelId as string, displayName: str(m.name) ?? (m.modelId as string) }));
    if (raw.length) return groupGeminiModels(raw);
  }
  // Fallback when a server only sends ACP configOptions without availableModels.
  const configs = Array.isArray(result?.configOptions) ? result.configOptions : [];
  const modelOpt = configs.map((c) => obj(c)).find((c) => c?.id === 'model');
  const options = Array.isArray(modelOpt?.options) ? modelOpt.options : [];
  return groupGeminiModels(
    options
      .map((o) => obj(o))
      .filter((o): o is Record<string, unknown> => !!o && typeof o.value === 'string')
      .map((o) => ({ value: o.value as string, displayName: str(o.name) ?? (o.value as string) })),
  );
}

/** The name a tool call is shown under: agy's own (`run_command`), else its kind. */
export function toolNameOf(call: Record<string, unknown>): string {
  return str(call.name) || str(call.kind) || str(call.title) || 'tool';
}

function firstStr(...vals: unknown[]): string | undefined {
  for (const v of vals) {
    if (typeof v === 'string' && v.trim()) return v;
  }
  return undefined;
}

const SWARM_NON_LAUNCH_ACTIONS = new Set(['status', 'list', 'list_channels', 'kill', 'kill_all', 'read_messages', 'post_message']);

function entryItems(id: string, entries: Array<Record<string, unknown>>, fallback: string): GeminiToolActivityItem[] {
  return entries.map((entry, idx) => {
    const itemId = entries.length === 1 ? id : `${id}#${idx}`;
    const prompt = firstStr(entry.Prompt, entry.prompt, entry.Task, entry.task, entry.Message, entry.message);
    const description =
      firstStr(
        entry.Description,
        entry.description,
        entry.Title,
        entry.title,
        entry.Prompt,
        entry.prompt,
        entry.Name,
        entry.name,
        entry.Role,
        entry.role,
        entry.TypeName,
        entry.typeName,
      ) ?? fallback;
    return { id: itemId, kind: 'agent', description, ...(prompt ? { prompt } : {}) };
  });
}

/**
 * Extract live subagent or command entries from an Antigravity `tool_call` / `tool_call_update`.
 * Returns an empty list for tools that do not represent a running subagent or command.
 */
export function extractGeminiToolActivity(call: Record<string, unknown>, id: string): GeminiToolActivityItem[] {
  const name = toolNameOf(call);
  const input = obj(call.rawInput) ?? obj(call.args) ?? {};

  if (name === 'invoke_subagent') {
    const list = (Array.isArray(input.Subagents) ? input.Subagents : Array.isArray(input.subagents) ? input.subagents : [])
      .map(obj)
      .filter((e): e is Record<string, unknown> => !!e);
    if (list.length > 0) return entryItems(id, list, 'Subagent');
    const prompt = firstStr(input.Prompt, input.prompt, input.Task, input.task, input.Message, input.message, call.title);
    const description =
      firstStr(input.Description, input.description, input.Prompt, input.prompt, input.Name, input.name, input.Role, input.role, input.TypeName, input.typeName, call.title) ??
      'Subagent';
    return [{ id, kind: 'agent', description, ...(prompt ? { prompt } : {}) }];
  }

  if (name === 'swarm') {
    const action = firstStr(input.Action, input.action)?.toLowerCase();
    if (action && SWARM_NON_LAUNCH_ACTIONS.has(action)) return [];
    const rawList = input.Workers ?? input.workers ?? input.Members ?? input.members ?? input.Subagents ?? input.subagents;
    const list = (Array.isArray(rawList) ? rawList : []).map(obj).filter((e): e is Record<string, unknown> => !!e);
    if (list.length > 0) return entryItems(id, list, 'Swarm');
    const prompt = firstStr(input.Prompt, input.prompt, input.Task, input.task, input.Goal, input.goal, input.Description, input.description, call.title);
    const description =
      firstStr(input.Description, input.description, input.Title, input.title, input.Name, input.name, input.Prompt, input.prompt, call.title) ??
      'Swarm';
    return [{ id, kind: 'agent', description, ...(prompt ? { prompt } : {}) }];
  }

  if (name === 'run_command') {
    const commandLine = firstStr(input.CommandLine, input.commandLine, input.command);
    const summary = firstStr(input.toolSummary, input.ToolSummary, input.description, input.Description, call.title);
    const prompt = summary ?? commandLine;
    const description = summary ?? commandLine ?? 'Command';
    return [{ id, kind: 'command', description, ...(prompt ? { prompt } : {}) }];
  }

  return [];
}

/** What a finished tool call produced, in a line or a screenful. */
export function toolSummary(call: Record<string, unknown>): string {
  const raw = obj(call.rawOutput);
  if (raw && typeof raw.output === 'string' && raw.output.trim()) return clip(raw.output.replace(/\r\n/g, '\n'), 1500);
  const parts: string[] = [];
  for (const item of Array.isArray(call.content) ? call.content : []) {
    const c = obj(item);
    if (!c) continue;
    if (c.type === 'diff') parts.push(`Edited ${str(c.path) ?? 'a file'}`);
    else if (c.type === 'content') {
      const text = str(obj(c.content)?.text);
      if (text) parts.push(text.replace(/\r\n/g, '\n'));
    }
  }
  if (parts.length) return clip(parts.join('\n'), 1500);
  if (raw && Object.keys(raw).length) return clip(JSON.stringify(raw), 1500);
  if (typeof call.rawOutput === 'string' && call.rawOutput.trim()) return clip(call.rawOutput, 1500);
  return call.status === 'failed' ? 'Failed' : 'Done';
}

/** What one turn has streamed so far. */
class Turn {
  message = '';
  thought = '';
  lastText = '';
  readonly started = new Map<string, { name: string; input: Record<string, unknown>; title?: string }>();
  readonly finished = new Set<string>();
}

/** What a runner has to know to go on where another left off. */
const KEPT = [
  'sessionId', 'inFlight', 'prompts', 'burstError', 'burstStopReason', 'burstTurnTokens', 'used', 'size', 'currentModel', 'currentEffort',
  'defaultModel', 'defaultEffort', 'supportedEfforts', 'activeTools',
] as const;
const KEPT_TURN = ['message', 'thought', 'lastText', 'started', 'finished'] as const;

export class GeminiRunner {
  private conn: AcpConnection | null = null;
  private sessionId: string | null = null;
  private opening: Promise<AcpConnection> | null = null;
  /** Bumped by stop(), so a turn cut off on purpose is not reported as a failure. */
  private generation = 0;
  /** Prompts sent while `agy` is still opening; drained once the session is ready. */
  private readonly openingQueue: Array<() => AcpBlock[]> = [];
  /** Number of `session/prompt` calls currently in flight on `agy`. */
  private inFlight = 0;
  /** The ids of those calls. */
  private readonly prompts = new Set<number>();
  private draining = false;
  private burstError: string | null = null;
  private burstStopReason = 'end_turn';
  private burstTurnTokens = 0;
  private turn = new Turn();
  /** True while session/load replays history we already have. */
  private replaying = false;
  private used: number | undefined;
  private size: number | undefined;
  private idleTimer: NodeJS.Timeout | null = null;
  /** The base model agy says it is running, when it has said. */
  currentModel: string | undefined;
  /** The thinking level agy says it is running, when it has said. */
  currentEffort: EffortLevel | undefined;
  /** The model agy opened with before our overrides, so clearing model back to default can restore it. */
  private defaultModel: string | undefined;
  /** The thinking level the active model defaults to, so clearing effort can restore it. */
  private defaultEffort: EffortLevel | undefined;
  /** Levels the active model supports from ACP configOptions; empty = none (e.g. Orchestrator); undefined = unknown. */
  private supportedEfforts: EffortLevel[] | undefined;
  /** Tool calls that notified `toolActivity` as running and have not yet finished. */
  private readonly activeTools = new Map<string, string[]>();

  constructor(
    private readonly host: GeminiHost,
    private readonly command: AcpCommand,
    private readonly idleMs = GEMINI_IDLE_MS,
  ) {}

  /** A turn is being sent or answered. */
  get running(): boolean {
    return this.inFlight > 0 || this.openingQueue.length > 0;
  }

  /** Prompts waiting while `agy` is still opening. */
  get queued(): number {
    return this.openingQueue.length;
  }

  /** Is an agy process up for this chat? */
  get live(): boolean {
    return !!this.conn?.alive;
  }

  /**
   * Send a prompt immediately if `agy` is already open (Antigravity injects
   * concurrent `session/prompt` calls straight into a live turn instead of
   * dropping them behind a client-side queue), or hold it only while opening
   * so a conversation found lost on reopening can still be told what it missed.
   */
  send(build: () => AcpBlock[]): void {
    this.clearIdle();
    if (this.conn?.alive && this.sessionId && !this.opening && !this.openingQueue.length) {
      this.dispatchPrompt(this.conn, build);
      return;
    }
    this.openingQueue.push(build);
    void this.openAndDrain();
  }

  /** Everything needed to go on from here in another process; null in the middle of something only this one can finish. */
  freeze(): Record<string, unknown> | null {
    if (!this.conn?.kept || !this.conn.alive || !this.sessionId || this.opening || this.draining || this.openingQueue.length) return null;
    // What a finished tool was called with is not asked for again.
    const started = new Map([...this.turn.started].map(([id, t]) => [id, this.turn.finished.has(id) ? { ...t, input: {} } : t]));
    return { ...fieldsOf(this, KEPT), nextId: this.conn.next, turn: fieldsOf({ ...this.turn, started }, KEPT_TURN) };
  }

  /** The process, when it can outlive this one. */
  get kept(): EngineProcess | null {
    return this.conn?.kept ?? null;
  }

  /** Go on with a running agy where the runner that froze this left off. */
  thaw(from: Record<string, unknown>, join: EngineProcess): void {
    setFields(this, KEPT, from);
    setFields(this.turn, KEPT_TURN, from.turn as Record<string, unknown>);
    const conn = this.connect({ join, nextId: Number(from.nextId) });
    for (const id of [...this.prompts]) this.awaitPrompt(id, conn.answerTo(id));
    if (!this.running) this.armIdle();
  }

  /** Let go of the process without ending it. */
  letGo(): void {
    this.generation++;
    this.clearIdle();
    this.conn = null;
  }

  /** Stop the turn under way (session/cancel); pending startup prompts are dropped. */
  cancel(): void {
    this.openingQueue.length = 0;
    this.host.cancelPermissions();
    if (this.inFlight > 0 && this.conn && this.sessionId) {
      this.conn.notify('session/cancel', { sessionId: this.sessionId });
    }
  }

  async setModel(model: string | undefined): Promise<void> {
    if (!this.conn?.alive || !this.sessionId) return;
    const target = model ? splitGeminiModelId(model).model : this.defaultModel;
    if (!target) return;
    try {
      const res = await this.conn.request('session/set_config_option', {
        sessionId: this.sessionId,
        configId: 'model',
        value: target,
      });
      if (this.syncConfig(res.configOptions)) {
        this.defaultEffort = this.currentEffort;
      } else {
        this.currentModel = target;
      }
    } catch (err) {
      if (!(err instanceof AcpError) || err.code !== -32601) throw err;
      await this.conn.request('session/set_model', { sessionId: this.sessionId, modelId: target });
      this.currentModel = target;
    }
  }

  async setEffort(effort: EffortLevel | undefined): Promise<void> {
    if (!this.conn?.alive || !this.sessionId) return;
    const target = effort ?? this.defaultEffort;
    if (!target) return;
    if (this.supportedEfforts !== undefined && !this.supportedEfforts.includes(target)) return;
    try {
      const res = await this.conn.request('session/set_config_option', {
        sessionId: this.sessionId,
        configId: 'thought_level',
        value: target,
      });
      if (!this.syncConfig(res.configOptions)) this.currentEffort = target;
    } catch (err) {
      if (!(err instanceof AcpError) || err.code !== -32601) throw err;
      if (!this.currentModel) return;
      await this.conn.request('session/set_model', { sessionId: this.sessionId, modelId: `${this.currentModel}-${target}` });
      this.currentEffort = target;
    }
  }

  /** Read model, thought_level and supported levels from ACP configOptions. Returns true when configOptions was present. */
  private syncConfig(raw: unknown): boolean {
    if (!Array.isArray(raw)) return false;
    const items = raw.map((c) => obj(c)).filter((c): c is Record<string, unknown> => !!c);
    const modelOpt = items.find((c) => c.id === 'model');
    if (modelOpt) {
      const val = str(modelOpt.currentValue);
      if (val) this.currentModel = splitGeminiModelId(val).model;
    }
    const effortOpt = items.find((c) => c.id === 'thought_level');
    if (effortOpt) {
      this.currentEffort = asEffort(effortOpt.currentValue);
      const opts = Array.isArray(effortOpt.options) ? effortOpt.options : [];
      this.supportedEfforts = opts
        .map((o) => asEffort(obj(o)?.value))
        .filter((e): e is EffortLevel => !!e);
    } else if (items.length) {
      // A model with no thought_level config option (such as Orchestrator).
      this.currentEffort = undefined;
      this.supportedEfforts = [];
    }
    return true;
  }

  async setMode(mode: SessionMeta['permissionMode']): Promise<void> {
    if (!this.conn?.alive || !this.sessionId) return;
    await this.conn.request('session/set_mode', { sessionId: this.sessionId, modeId: acpMode(mode) });
  }

  /** Stop the agy process. The conversation stays in agy's store; the next send resumes it. */
  async stop(): Promise<void> {
    this.generation++;
    this.openingQueue.length = 0;
    this.inFlight = 0;
    this.prompts.clear();
    this.clearIdle();
    this.clearActiveTools();
    // Nobody is left to act on an answer: tell the clients showing the question.
    this.host.cancelPermissions();
    const conn = this.conn;
    this.conn = null;
    this.sessionId = null;
    this.opening = null;
    await conn?.close();
  }

  private clearActiveTools(): void {
    if (this.activeTools.size === 0) return;
    this.activeTools.clear();
    this.host.toolsCleared?.();
  }

  private clearIdle(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private armIdle(): void {
    this.clearIdle();
    if (!this.conn) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.running) return;
      this.host.log(`session ${this.host.meta.id} idle: stopping its Antigravity process`);
      void this.stop();
    }, this.idleMs);
    this.idleTimer.unref();
  }

  private async openAndDrain(): Promise<void> {
    if (this.draining) return;
    this.draining = true;
    this.clearIdle();
    const gen = this.generation;
    let dispatched = 0;
    try {
      const conn = await this.ensureSession();
      if (gen !== this.generation) return;
      while (this.openingQueue.length && this.conn?.alive && this.sessionId && gen === this.generation) {
        const build = this.openingQueue.shift();
        if (build) {
          dispatched++;
          this.dispatchPrompt(conn, build);
        }
      }
      if (dispatched === 0 && this.inFlight === 0 && !this.openingQueue.length && gen === this.generation) {
        this.clearActiveTools();
        this.host.turnEnded({ stopReason: 'cancelled', text: this.turn.lastText });
        this.armIdle();
      }
    } catch (err) {
      if (gen !== this.generation) return;
      this.openingQueue.length = 0;
      this.flush();
      if (this.inFlight === 0) {
        this.clearActiveTools();
        this.host.turnFailed(err instanceof Error ? err.message : String(err), { opening: true });
        this.armIdle();
      } else if (!this.burstError) {
        this.burstError = err instanceof Error ? err.message : String(err);
      }
    } finally {
      this.draining = false;
      if (this.openingQueue.length && gen === this.generation) void this.openAndDrain();
    }
  }

  private dispatchPrompt(conn: AcpConnection, build: () => AcpBlock[]): void {
    if (this.inFlight === 0) {
      this.turn = new Turn();
      this.burstError = null;
      this.burstStopReason = 'end_turn';
      this.burstTurnTokens = 0;
    }
    this.inFlight++;
    const prompt = build();
    const id = conn.next;
    this.prompts.add(id);
    this.awaitPrompt(id, conn.request('session/prompt', { sessionId: this.sessionId, prompt }));
  }

  private awaitPrompt(id: number, answer: Promise<Record<string, unknown>>): void {
    const gen = this.generation;
    void answer
      .then((result) => {
        if (gen !== this.generation) return;
        const usage = obj(result.usage);
        const num = (v: unknown): number => (typeof v === 'number' ? v : 0);
        if (usage) {
          this.host.tokens?.(usage);
          this.burstTurnTokens += num(usage.inputTokens) + num(usage.outputTokens) + num(usage.thoughtTokens);
        }
        const reason = str(result.stopReason) ?? 'end_turn';
        if (reason === 'cancelled' || this.burstStopReason !== 'cancelled') {
          this.burstStopReason = reason;
        }
      })
      .catch((err) => {
        if (gen !== this.generation) return;
        if (!this.burstError) this.burstError = err instanceof Error ? err.message : String(err);
      })
      .finally(() => {
        if (gen !== this.generation) return;
        this.prompts.delete(id);
        this.inFlight--;
        if (this.inFlight > 0 || this.openingQueue.length > 0) return;
        this.flush();
        this.clearActiveTools();
        if (this.burstError) {
          this.host.turnFailed(this.burstError);
        } else {
          this.host.turnEnded({
            stopReason: this.burstStopReason,
            text: this.turn.lastText,
            ...(this.used !== undefined ? { contextTokens: this.used } : {}),
            ...(this.size !== undefined ? { contextWindow: this.size } : {}),
            ...(this.burstTurnTokens ? { turnTokens: this.burstTurnTokens } : {}),
          });
        }
        this.armIdle();
      });
  }

  private async ensureSession(): Promise<AcpConnection> {
    if (this.conn?.alive && this.sessionId) return this.conn;
    if (!this.opening) {
      this.opening = this.open().finally(() => {
        this.opening = null;
      });
    }
    return this.opening;
  }

  private connect(kept?: AcpProcess): AcpConnection {
    const meta = this.host.meta;
    const conn: AcpConnection = new AcpConnection(this.command, this.host.workingDirectory(), {
      notification: (method, params) => {
        if (this.conn !== conn) return;
        this.host.touch();
        if (method === 'session/update') this.onUpdate(params);
      },
      request: (method, params) => {
        if (this.conn !== conn) return Promise.reject(new Error('stale'));
        this.host.touch();
        if (method === 'session/request_permission') return this.onPermission(params);
        return Promise.reject(new Error(`unsupported: ${method}`));
      },
      exit: (code, signal) => {
        if (this.conn !== conn) return;
        this.host.log(`session ${meta.id} Antigravity exited (code ${String(code)}, signal ${String(signal)})`);
        this.clearActiveTools();
        this.host.cancelPermissions();
        this.conn = null;
        this.sessionId = null;
      },
    }, { CLAUDE_PERSIST_SESSION: meta.id }, 'Antigravity', kept);
    this.conn = conn;
    return conn;
  }

  private async open(): Promise<AcpConnection> {
    const meta = this.host.meta;
    const cwd = this.host.workingDirectory();
    const conn = this.connect(this.host.startEngine && { start: (command, dir, env) => this.host.startEngine!(command, dir, env) });
    this.used = undefined;
    this.size = undefined;
    await conn.request('initialize', {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    });
    let opened: Record<string, unknown> | undefined;
    const boardMcpUrl = this.host.boardMcpUrl?.();
    const macMcpUrl = this.host.macMcpUrl?.();
    const mcpServers = [
      ...(boardMcpUrl ? [{ type: 'http', name: BOARD_SERVER, url: boardMcpUrl, headers: [] }] : []),
      ...(macMcpUrl ? [{ type: 'http', name: MAC_SERVER, url: macMcpUrl, headers: [] }] : []),
    ];
    const boardMeta = boardMcpUrl ? { _meta: { antigravity: { systemPrompt: { append: BOARD_INSTRUCTIONS } } } } : {};
    const previous = meta.geminiSessionId;
    if (previous && meta.geminiForkPending) {
      // A fork's first turn: branch the original's conversation into one of
      // its own, leaving the original as it was. Where agy cannot, start
      // afresh and be told the chat so far, as a lost conversation is.
      try {
        const forked = await conn.request('session/fork', { sessionId: previous, cwd, mcpServers, ...boardMeta });
        const id = str(forked.sessionId);
        if (!id) throw new AcpError('Antigravity did not name the forked session', null);
        opened = forked;
        meta.geminiSessionId = id;
      } catch (err) {
        if (!(err instanceof AcpError) || !conn.alive) throw err;
        this.host.log(`session ${meta.id} could not fork Antigravity session ${previous}: ${err.message}`);
        delete meta.geminiSessionId;
        this.host.contextLost(previous, 'fork');
      }
      delete meta.geminiForkPending;
      this.host.metaChanged();
    } else if (previous) {
      const params = { sessionId: previous, cwd, mcpServers, ...boardMeta };
      // resume reopens without replaying history; load replays it, which we
      // already have and ignore. agy 1.5 supports both.
      try {
        opened = await conn.request('session/resume', params);
      } catch (err) {
        if (!(err instanceof AcpError) || !conn.alive) throw err;
        try {
          this.replaying = true;
          opened = await conn.request('session/load', params);
        } catch (err2) {
          if (!(err2 instanceof AcpError) || !conn.alive) throw err2;
          this.host.log(`session ${meta.id} could not reopen Antigravity session ${previous}: ${err2.message}`);
          opened = undefined;
        } finally {
          this.replaying = false;
        }
      }
      if (!opened) {
        delete meta.geminiSessionId;
        this.host.metaChanged();
        this.host.contextLost(previous, 'reopen');
      }
    }
    if (!opened) {
      const created = await conn.request('session/new', { cwd, mcpServers, ...boardMeta });
      opened = created;
      const id = str(created.sessionId);
      if (!id) throw new Error('Antigravity did not start a session');
      meta.geminiSessionId = id;
      this.host.metaChanged();
    }
    this.sessionId = meta.geminiSessionId ?? null;
    const models = modelsOf(opened);
    if (models.length) this.host.models?.(models);
    this.supportedEfforts = undefined;
    if (!this.syncConfig(opened.configOptions)) {
      const rawCurrent = str(obj(opened.models)?.currentModelId);
      const split = rawCurrent ? splitGeminiModelId(rawCurrent) : undefined;
      this.currentModel = split?.model;
      this.currentEffort = split?.effort;
    }
    this.defaultModel = this.currentModel;
    this.defaultEffort = this.currentEffort;
    // Legacy persisted sessions may still hold a flat `model-effort` id; split it once.
    let wantedModel = meta.geminiModel;
    let wantedEffort = meta.geminiEffort;
    if (wantedModel) {
      const split = splitGeminiModelId(wantedModel);
      if (split.effort) {
        wantedModel = split.model;
        meta.geminiModel = split.model;
        if (!wantedEffort) {
          wantedEffort = split.effort;
          meta.geminiEffort = split.effort;
        }
        this.host.metaChanged();
      }
    }
    // Neither the model, effort, nor mode survives a reopen: agy starts each on its default.
    if (wantedModel && wantedModel !== this.currentModel) {
      try {
        await this.setModel(wantedModel);
      } catch (err) {
        this.host.append({
          type: 'status',
          status: 'running',
          detail: `Could not switch Gemini to ${wantedModel}: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    }
    if (wantedEffort && wantedEffort !== this.currentEffort) {
      try {
        await this.setEffort(wantedEffort);
      } catch (err) {
        this.host.append({
          type: 'status',
          status: 'running',
          detail: `Could not set Gemini effort to ${wantedEffort}: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    }
    if (acpMode(meta.permissionMode) !== 'default') {
      try {
        await this.setMode(meta.permissionMode);
      } catch {
        // Not fatal: the permission prompts still come to us.
      }
    }
    return conn;
  }

  private flushThought(): void {
    const text = this.turn.thought.trim();
    this.turn.thought = '';
    if (text) this.host.append({ type: 'thinking', text });
  }

  private flushMessage(): void {
    const text = this.turn.message;
    this.turn.message = '';
    if (text.trim()) {
      this.turn.lastText = text;
      this.host.append({ type: 'assistant_text', text });
    }
  }

  private flush(): void {
    this.flushThought();
    this.flushMessage();
  }

  private onUpdate(params: Record<string, unknown>): void {
    if (this.replaying) return;
    const u = obj(params.update);
    if (!u) return;
    switch (u.sessionUpdate) {
      case 'agent_message_chunk': {
        const text = str(obj(u.content)?.text);
        if (!text) return;
        this.flushThought();
        this.turn.message += text;
        this.host.delta(text);
        return;
      }
      case 'agent_thought_chunk': {
        const text = str(obj(u.content)?.text);
        if (!text) return;
        this.flushMessage();
        this.turn.thought += text;
        this.host.thinkingDelta(text);
        return;
      }
      case 'tool_call':
      case 'tool_call_update':
        this.flush();
        this.onTool(u);
        return;
      case 'usage_update':
        if (typeof u.used === 'number') this.used = u.used;
        if (typeof u.size === 'number') this.size = u.size;
        return;
      case 'session_info_update': {
        const title = str(u.title)?.trim();
        if (title) this.host.retitle(title);
        return;
      }
      case 'config_option_update':
        this.syncConfig(u.configOptions);
        return;
      default:
        // available_commands_update, current_mode_update, plan: nothing to show.
        return;
    }
  }

  private onTool(call: Record<string, unknown>): void {
    const id = str(call.toolCallId);
    if (!id) return;
    const prev = this.turn.started.get(id);
    const rawInput = obj(call.rawInput) ?? obj(call.args);
    const input = rawInput ?? prev?.input ?? {};
    const name = str(call.name) || prev?.name || str(call.kind) || str(call.title) || 'tool';
    const title = str(call.title) ?? prev?.title;

    if (!prev) {
      this.turn.started.set(id, { name, input, title });
      // Drawn like Claude's tools: same names, same argument names.
      const shown = asClaudeTool(name, input);
      this.host.append({
        type: 'tool_use',
        toolUseId: id,
        toolName: shown.toolName,
        input: shown.input,
      });
    } else {
      if (rawInput) prev.input = rawInput;
      if (title) prev.title = title;
    }

    const terminal = call.status === 'completed' || call.status === 'failed';
    if (!terminal) {
      const items = extractGeminiToolActivity({ ...call, name, ...(title ? { title } : {}), rawInput: input }, id);
      if (items.length > 0) {
        this.activeTools.set(id, items.map((i) => i.id));
        this.host.toolActivity?.({ state: 'running', callId: id, items });
      }
    } else if (!this.turn.finished.has(id)) {
      this.turn.finished.add(id);
      this.host.append({ type: 'tool_result', toolUseId: id, summary: toolSummary(call), isError: call.status === 'failed' });
      const itemIds = this.activeTools.get(id);
      if (itemIds) {
        this.activeTools.delete(id);
        this.host.toolActivity?.({ state: 'ended', callId: id, itemIds });
      }
    }
  }

  private async onPermission(params: Record<string, unknown>): Promise<unknown> {
    const call = obj(params.toolCall) ?? {};
    // The card the question is about, in case agy asks before announcing the call.
    this.flush();
    this.onTool({ ...call, status: 'pending' });
    const input = obj(call.rawInput) ?? obj(call.args) ?? {};
    const tool = toolNameOf(call);
    const allow = macAllows(tool, this.host.meta.permissionMode) || (await this.host.askPermission(tool, input));
    const options = (Array.isArray(params.options) ? params.options : []).map((o) => obj(o) ?? {});
    const wanted = allow ? 'allow_once' : 'reject_once';
    const prefix = allow ? 'allow' : 'reject';
    const pick =
      options.find((o) => o.kind === wanted) ?? options.find((o) => str(o.kind)?.startsWith(prefix)) ?? { optionId: allow ? 'allow' : 'deny' };
    return { outcome: { outcome: 'selected', optionId: pick.optionId } };
  }
}
