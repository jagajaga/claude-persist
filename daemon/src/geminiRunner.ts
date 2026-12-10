// Runs a chat's turns on Google's Antigravity CLI (`agy acp`).
//
// The chat itself -- its event log, permissions, status, parking for restarts
// -- stays in DaemonSession. This is only the seam where a Claude chat would
// have its SDK query: one long-lived agy process per active Gemini chat,
// started on the first message in the chat's folder, its ACP session resumed
// from meta.geminiSessionId, and what agy streams turned into the same
// ChatEvents a Claude turn produces.
import type { ChatEvent, EngineModel, SessionStatus } from '@claude-persist/shared';
import type { SessionMeta } from './registry.js';
import { AcpConnection, AcpError, type AcpCommand } from './acp.js';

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

/** What the runner needs from the chat it runs. */
export interface GeminiHost {
  readonly meta: SessionMeta;
  workingDirectory(): string;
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
  /** Agy said something: the turn is alive (for the stall watchdog and `busy`). */
  touch(): void;
  /** Agy's own conversation could not be reopened; a new one is starting. */
  contextLost(previousId: string): void;
  turnEnded(end: GeminiTurnEnd): void;
  turnFailed(message: string): void;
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

/** The models in a session/new or session/resume answer. */
export function modelsOf(result: Record<string, unknown> | undefined): EngineModel[] {
  const list = obj(result?.models)?.availableModels;
  if (!Array.isArray(list)) return [];
  return list
    .map((m) => obj(m))
    .filter((m): m is Record<string, unknown> => !!m && typeof m.modelId === 'string')
    .map((m) => ({ value: m.modelId as string, displayName: str(m.name) ?? (m.modelId as string) }));
}

/** The name a tool call is shown under: agy's own (`run_command`), else its kind. */
export function toolNameOf(call: Record<string, unknown>): string {
  return str(call.name) || str(call.kind) || str(call.title) || 'tool';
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
  readonly started = new Set<string>();
  readonly finished = new Set<string>();
}

export class GeminiRunner {
  private conn: AcpConnection | null = null;
  private sessionId: string | null = null;
  private opening: Promise<AcpConnection> | null = null;
  /** Bumped by stop(), so a turn cut off on purpose is not reported as a failure. */
  private generation = 0;
  private readonly queue: Array<() => AcpBlock[]> = [];
  private inFlight = false;
  private turn = new Turn();
  /** True while session/load replays history we already have. */
  private replaying = false;
  private used: number | undefined;
  private size: number | undefined;
  private idleTimer: NodeJS.Timeout | null = null;
  /** The model agy says it is running, when it has said. */
  currentModel: string | undefined;

  constructor(
    private readonly host: GeminiHost,
    private readonly command: AcpCommand,
    private readonly idleMs = GEMINI_IDLE_MS,
  ) {}

  /** A turn is being sent or answered. */
  get running(): boolean {
    return this.inFlight || this.queue.length > 0;
  }

  /** Prompts waiting behind the one in flight. */
  get queued(): number {
    return this.queue.length;
  }

  /** Is an agy process up for this chat? */
  get live(): boolean {
    return !!this.conn?.alive;
  }

  /**
   * Queue a prompt. `build` runs only once agy's session is open, right before
   * it is sent, so a conversation found lost on reopening can still be told
   * what it missed.
   */
  send(build: () => AcpBlock[]): void {
    this.queue.push(build);
    void this.pump();
  }

  /** Stop the turn under way (session/cancel); queued prompts are dropped. */
  cancel(): void {
    this.queue.length = 0;
    this.host.cancelPermissions();
    if (this.inFlight && this.conn && this.sessionId) this.conn.notify('session/cancel', { sessionId: this.sessionId });
  }

  async setModel(model: string | undefined): Promise<void> {
    if (!model || !this.conn?.alive || !this.sessionId) return;
    await this.conn.request('session/set_model', { sessionId: this.sessionId, modelId: model });
    this.currentModel = model;
  }

  async setMode(mode: SessionMeta['permissionMode']): Promise<void> {
    if (!this.conn?.alive || !this.sessionId) return;
    await this.conn.request('session/set_mode', { sessionId: this.sessionId, modeId: acpMode(mode) });
  }

  /** Stop the agy process. The conversation stays in agy's store; the next send resumes it. */
  async stop(): Promise<void> {
    this.generation++;
    this.queue.length = 0;
    this.clearIdle();
    const conn = this.conn;
    this.conn = null;
    this.sessionId = null;
    this.opening = null;
    await conn?.close();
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

  private async pump(): Promise<void> {
    if (this.inFlight) return;
    const build = this.queue.shift();
    if (!build) return;
    this.inFlight = true;
    this.clearIdle();
    const gen = this.generation;
    try {
      const conn = await this.ensureSession();
      if (gen !== this.generation) return;
      this.turn = new Turn();
      const result = await conn.request('session/prompt', { sessionId: this.sessionId, prompt: build() });
      if (gen !== this.generation) return;
      this.flush();
      const usage = obj(result.usage);
      const num = (v: unknown): number => (typeof v === 'number' ? v : 0);
      const turnTokens = usage ? num(usage.inputTokens) + num(usage.outputTokens) + num(usage.thoughtTokens) : 0;
      this.host.turnEnded({
        stopReason: str(result.stopReason) ?? 'end_turn',
        text: this.turn.lastText,
        ...(this.used !== undefined ? { contextTokens: this.used } : {}),
        ...(this.size !== undefined ? { contextWindow: this.size } : {}),
        ...(turnTokens ? { turnTokens } : {}),
      });
    } catch (err) {
      if (gen !== this.generation) return;
      this.flush();
      this.host.turnFailed(err instanceof Error ? err.message : String(err));
    } finally {
      if (gen === this.generation) {
        this.inFlight = false;
        if (this.queue.length) void this.pump();
        else this.armIdle();
      }
    }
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

  private async open(): Promise<AcpConnection> {
    const meta = this.host.meta;
    const cwd = this.host.workingDirectory();
    const conn = new AcpConnection(this.command, cwd, {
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
        this.conn = null;
        this.sessionId = null;
      },
    });
    this.conn = conn;
    this.used = undefined;
    this.size = undefined;
    await conn.request('initialize', {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    });
    let opened: Record<string, unknown> | undefined;
    const previous = meta.geminiSessionId;
    if (previous) {
      const params = { sessionId: previous, cwd, mcpServers: [] };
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
        this.host.contextLost(previous);
      }
    }
    if (!opened) {
      const created = await conn.request('session/new', { cwd, mcpServers: [] });
      opened = created;
      const id = str(created.sessionId);
      if (!id) throw new Error('Antigravity did not start a session');
      meta.geminiSessionId = id;
      this.host.metaChanged();
    }
    this.sessionId = meta.geminiSessionId ?? null;
    const models = modelsOf(opened);
    if (models.length) this.host.models?.(models);
    this.currentModel = str(obj(opened.models)?.currentModelId);
    // Neither the model nor the mode survives a reopen: agy starts each on its default.
    if (meta.geminiModel && meta.geminiModel !== this.currentModel) {
      try {
        await this.setModel(meta.geminiModel);
      } catch (err) {
        this.host.append({
          type: 'status',
          status: 'running',
          detail: `Could not switch Gemini to ${meta.geminiModel}: ${err instanceof Error ? err.message : String(err)}`,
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
      default:
        // available_commands_update, config_option_update, current_mode_update, plan: nothing to show.
        return;
    }
  }

  private onTool(call: Record<string, unknown>): void {
    const id = str(call.toolCallId);
    if (!id) return;
    if (!this.turn.started.has(id)) {
      this.turn.started.add(id);
      this.host.append({
        type: 'tool_use',
        toolUseId: id,
        toolName: toolNameOf(call),
        input: call.rawInput ?? call.args ?? {},
      });
    }
    if ((call.status === 'completed' || call.status === 'failed') && !this.turn.finished.has(id)) {
      this.turn.finished.add(id);
      this.host.append({ type: 'tool_result', toolUseId: id, summary: toolSummary(call), isError: call.status === 'failed' });
    }
  }

  private async onPermission(params: Record<string, unknown>): Promise<unknown> {
    const call = obj(params.toolCall) ?? {};
    // The card the question is about, in case agy asks before announcing the call.
    this.flush();
    this.onTool({ ...call, status: 'pending' });
    const input = obj(call.rawInput) ?? obj(call.args) ?? {};
    const allow = await this.host.askPermission(toolNameOf(call), input);
    const options = (Array.isArray(params.options) ? params.options : []).map((o) => obj(o) ?? {});
    const wanted = allow ? 'allow_once' : 'reject_once';
    const prefix = allow ? 'allow' : 'reject';
    const pick =
      options.find((o) => o.kind === wanted) ?? options.find((o) => str(o.kind)?.startsWith(prefix)) ?? { optionId: allow ? 'allow' : 'deny' };
    return { outcome: { outcome: 'selected', optionId: pick.optionId } };
  }
}
