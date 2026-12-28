// Runs a chat's turns on OpenAI's Codex (`codex app-server`).
//
// The chat itself -- its event log, permissions, status, parking for limits
// and restarts -- stays in DaemonSession, as for Gemini. This is only the seam
// where a Claude chat would have its SDK query: one long-lived app-server per
// active Codex chat, started in the chat's folder under the chat's Codex
// account (CODEX_HOME), its thread resumed from meta.codexThreadId, and what
// Codex streams turned into the same ChatEvents a Claude turn produces.
//
// Codex speaks JSON-RPC over stdio (newline-delimited, as ACP is), so the
// connection is AcpConnection's. The protocol is Codex's own: threads and
// turns, typed thread items, and approvals it asks of us as server requests.
import type { ChatEvent, CodexLimit, EngineModel } from '@claude-persist/shared';
import type { SessionMeta } from './registry.js';
import { AcpConnection, AcpError, type AcpCommand, type AcpProcess } from './acp.js';
import { fieldsOf, setFields, type EngineProcess } from './engines.js';
import { codexLimitsFrom, codexModelsFrom, type CodexCommand } from './codexServer.js';
import { BOARD_INSTRUCTIONS, BOARD_SERVER } from './boardMcp.js';
import { macAllows } from './macMcp.js';
import { codexSharedHome, codexThreadConfig, shareCodexThreads } from './codexSetup.js';
import { agentHeadline, codexItemResult, codexItemTools, planAsTodos, type CodexShownTool } from './codexTools.js';
import { agentTag } from './agents.js';
import type { GeminiToolActivity, GeminiToolActivityItem } from './geminiRunner.js';

/** A Codex chat nobody has written to for this long gives its app-server back. */
export const CODEX_IDLE_MS = 20 * 60_000;

/** One part of a message to Codex (its UserInput). */
export type CodexInput =
  | { type: 'text'; text: string; text_elements: never[] }
  | { type: 'image'; url: string }
  | { type: 'localImage'; path: string }
  | { type: 'skill'; name: string; path: string };

/** How a turn on Codex ended, for the session to record. */
export interface CodexTurnEnd {
  /** 'cancelled' when interrupted; 'compacted' for a /compact. */
  stopReason: 'end_turn' | 'cancelled' | 'compacted';
  /** The last thing the model said this turn, for the result's summary. */
  text: string;
  /** Context in use after the turn. */
  contextTokens?: number;
  contextWindow?: number;
  /** Tokens this turn consumed, not counting cached reads. */
  turnTokens?: number;
  /** How long the turn took, as Codex measured it. */
  durationMs?: number;
}

/** What a failure means for the chat: wait out a limit, move off a dead login, ask again later, or say so. */
export type CodexFailureKind = 'limit' | 'auth' | 'overload' | 'other';

export interface CodexTurnFailure {
  message: string;
  kind: CodexFailureKind;
  /** When the used-up window comes back (epoch ms), as Codex last reported it; null when it has not said. */
  resetAt?: number | null;
  /** Codex failed before a thread was up, so the model never saw the message. */
  opening?: boolean;
}

export type CodexToolActivity = GeminiToolActivity;
export type CodexToolActivityItem = GeminiToolActivityItem;

/** A question Codex asks the person (`item/tool/requestUserInput`), as a question card shows it. */
export interface CodexQuestion {
  question: string;
  header: string;
  multiSelect?: boolean;
  options: Array<{ label: string; description?: string }>;
}

/** What the runner needs from the chat it runs. */
export interface CodexHost {
  readonly meta: SessionMeta;
  workingDirectory(): string;
  /** The MCP servers this chat's threads get (Claude's user servers and its task board), as Codex config. */
  mcpServers?(): Record<string, unknown>;
  /** An event for the chat; `call` is the spawn call of the subagent that wrote it, its events tagged with `agent`. */
  append(event: ChatEvent, call?: string): void;
  delta(text: string): void;
  thinkingDelta(text: string): void;
  metaChanged(): void;
  /** Codex named the thread. */
  retitle(title: string): void;
  /** May this tool run? Asks the person unless the chat's permissions say. */
  askPermission(toolName: string, input: Record<string, unknown>): Promise<boolean>;
  /** Put Codex's questions to the person; answers keyed by question text, null when dismissed. */
  askQuestions?(questions: CodexQuestion[]): Promise<Record<string, string> | null>;
  /**
   * An MCP server's form or page to open (`mcpServer/elicitation/request`), put
   * to the person: 'accept' with the form's content, 'decline' when refused,
   * 'cancel' when the turn stopped first.
   */
  elicit?(request: { serverName: string; message: string; mode: string; requestedSchema?: unknown; url?: string }): Promise<{
    action: 'accept' | 'decline' | 'cancel';
    content?: Record<string, unknown>;
  }>;
  /** Anything still waiting for an answer is moot: answer it no (a form: cancel it). */
  cancelPermissions(): void;
  /** Starts Codex where it outlives this daemon; without it, as a child of this one. */
  startEngine?(command: AcpCommand, cwd: string, env: NodeJS.ProcessEnv): EngineProcess;
  /** Codex said something: the turn is alive (for the stall watchdog). */
  touch(): void;
  /** A subagent or command started or finished. */
  tokens?(usage: Record<string, unknown>, id?: string): void;
  toolActivity?(update: CodexToolActivity): void;
  /** A subagent took a step (a tool call): its count and last tool, for the board. */
  agentProgress?(id: string, lastTool: string): void;
  /** All live tool activities ended (turn ended, stopped, or Codex exited). */
  toolsCleared?(): void;
  /** Codex's thread could not be reopened (or, for a fork, branched); a new one is starting. */
  contextLost(previousId: string, why: 'reopen' | 'fork'): void;
  turnEnded(end: CodexTurnEnd): void;
  turnFailed(failure: CodexTurnFailure): void;
  /** The models `model/list` offered. */
  models?(models: EngineModel[]): void;
  /** Codex reported the account's usage (`account/rateLimits/updated`): its raw snapshot, and all windows known so far. */
  rateLimits?(snapshot: unknown, limits: CodexLimit[]): void;
  log(message: string): void;
}

type Json = Record<string, unknown>;

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v ? v : undefined;
}

function obj(v: unknown): Json | undefined {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : undefined;
}

function num(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

/** How long a thread another app-server still writes is waited for: 10 x 500 ms. */
const WRITER_RETRIES = 10;
const WRITER_RETRY_MS = 500;

// ---------------------------------------------------------------- permissions

/** Codex's `granular` policy: which kinds of question it may still put to us. */
export interface CodexGranularPolicy {
  granular: { sandbox_approval: boolean; rules: boolean; skill_approval: boolean; request_permissions: boolean; mcp_elicitations: boolean };
}
export type CodexApprovalPolicy = 'never' | 'on-request' | 'untrusted' | CodexGranularPolicy;

/**
 * Bypass: nothing is asked -- except an MCP server's form, which is the
 * person's to fill in on any mode, as on Claude. 'never' would have Codex
 * decline every form itself.
 */
export const CODEX_BYPASS_POLICY: CodexGranularPolicy = {
  granular: { sandbox_approval: false, rules: false, skill_approval: false, request_permissions: false, mcp_elicitations: true },
};
export type CodexSandboxMode = 'read-only' | 'workspace-write' | 'danger-full-access';

/**
 * How a chat's permission mode runs on Codex. Codex's own sandbox is never
 * used, as Claude has none: every mode runs with full access, and permission
 * comes from approvals. Bypass and super bypass are never asked; every other
 * mode runs 'untrusted', so Codex asks before each command and each file change
 * and codexApprovalRoute decides who answers.
 */
export function codexPolicy(
  mode: SessionMeta['permissionMode'],
  autoApprove?: boolean,
): { approvalPolicy: CodexApprovalPolicy; sandbox: CodexSandboxMode; sandboxPolicy: Json } {
  const approvalPolicy: CodexApprovalPolicy = autoApprove || mode === 'bypassPermissions' ? CODEX_BYPASS_POLICY : 'untrusted';
  return { approvalPolicy, sandbox: 'danger-full-access', sandboxPolicy: { type: 'dangerFullAccess' } };
}

/** What kind of thing Codex asks to be allowed. */
export type CodexApprovalKind = 'command' | 'fileChange' | 'permissions' | 'mcp';

/** Anything in a command line that can write, delete or run something else, even inside a read. */
const UNSAFE_IN_READ = /[>;&`]|\$\(|<\(|(^|\s)-(delete|exec|execdir|ok|okdir|fprint0?|fprintf|fls)\b|\bsed\b[^|]*\s-[A-Za-z]*i|(^|\s)--in-place\b|(^|\s)--output\b/;

/**
 * Whether a command only reads: Codex parsed every part of it as a read, a
 * listing or a search, and nothing in it redirects, chains or deletes. Codex
 * 0.179 asks about such commands even under 'untrusted' ('ls' included), so
 * the daemon lets them run itself, as Claude runs its read tools unasked.
 */
export function codexReadOnlyCommand(command: unknown, actions: unknown): boolean {
  if (!Array.isArray(actions) || actions.length === 0) return false;
  const lines = [typeof command === 'string' ? command : ''];
  for (const a of actions) {
    const action = a && typeof a === 'object' ? (a as Json) : null;
    if (!action || !['read', 'listFiles', 'search'].includes(action.type as string)) return false;
    if (typeof action.command === 'string') lines.push(action.command);
  }
  return !lines.some((l) => UNSAFE_IN_READ.test(l));
}

/**
 * Who answers an approval: allowed outright (bypass, super bypass, commands
 * that only read, and file edits under acceptEdits), refused outright (in plan
 * mode every edit, command and widening of access, as Claude's plan mode
 * refuses them), or put to the person.
 */
export function codexApprovalRoute(
  kind: CodexApprovalKind,
  mode: SessionMeta['permissionMode'],
  autoApprove?: boolean,
  readOnly?: boolean,
): 'allow' | 'deny' | 'ask' {
  if (autoApprove || mode === 'bypassPermissions') return 'allow';
  if (kind === 'command' && readOnly) return 'allow';
  if (mode === 'plan') return kind === 'mcp' ? 'ask' : 'deny';
  if (kind === 'fileChange' && mode === 'acceptEdits') return 'allow';
  return 'ask';
}

// ---------------------------------------------------------------- models and limits

/** When a used-up account can work again: the latest reset among the windows that are full; null when none is known full. */
export function codexResetAt(limits: CodexLimit[]): number | null {
  const full = limits.filter((l) => l.usedPercent >= 100 && l.resetsAt !== null).map((l) => l.resetsAt as number);
  return full.length ? Math.max(...full) : null;
}

/** What a Codex error means: its codexErrorInfo first, its words second. */
export function classifyCodexError(error: Json | undefined): CodexFailureKind {
  const info = error?.codexErrorInfo;
  const message = `${str(error?.message) ?? ''} ${str(error?.additionalDetails) ?? ''}`;
  if (typeof info === 'string') {
    if (info === 'usageLimitExceeded' || info === 'rateLimitExceeded') return 'limit';
    if (info === 'unauthorized') return 'auth';
    if (info === 'serverOverloaded' || info === 'internalServerError') return 'overload';
  } else {
    const inner = obj(Object.values(obj(info) ?? {})[0]);
    const status = num(inner?.httpStatusCode);
    if (status === 401 || status === 403) return 'auth';
    if (status === 429) return 'limit';
    if (status !== undefined && status >= 500) return 'overload';
  }
  if (/usage limit|rate.?limit|too many requests|\b429\b/i.test(message)) return 'limit';
  if (/\b401\b|unauthori[sz]ed|not (?:signed|logged) in|log ?in again|token (?:has )?expired|refresh token/i.test(message)) return 'auth';
  if (/overloaded|\b50[23]\b|temporarily unavailable|high demand/i.test(message)) return 'overload';
  return 'other';
}

/** Items that are not tool calls: subagent activity gets its own handling. */
const SILENT_ITEMS = new Set(['userMessage', 'hookPrompt', 'contextCompaction', 'enteredReviewMode', 'exitedReviewMode', 'functionCallOutput', 'sleep', 'subAgentActivity']);

/** A reasoning item's words: its summary when it has one, else its raw text. */
function reasoningText(item: Json): string {
  const parts = (Array.isArray(item.summary) && item.summary.length ? item.summary : Array.isArray(item.content) ? item.content : []).filter(
    (p): p is string => typeof p === 'string' && !!p.trim(),
  );
  return parts.join('\n\n').trim();
}

// ---------------------------------------------------------------- the runner

/** One queued message, or a /compact. */
type Queued = { kind: 'input'; build: () => CodexInput[] } | { kind: 'compact' };

/** The cards one thread has shown: the main thread's this turn, or a subagent's. */
interface CardScope {
  /** Cards shown, by card id. */
  readonly shown: Set<string>;
  readonly finished: Set<string>;
  /** Items seen at item/started, for an approval that names only the item. */
  readonly items: Map<string, Json>;
  /** Set for a subagent: its badge, the spawn call its events are kept under, and its activity key. */
  readonly agent?: { tag: string; call: string; key: string; boardId: string };
}

/** What one turn has streamed so far. */
class TurnState implements CardScope {
  message = '';
  thought = '';
  lastText = '';
  readonly shown = new Set<string>();
  readonly finished = new Set<string>();
  readonly items = new Map<string, Json>();
  plans = 0;
  tokensAtStart: number | undefined;
}

/**
 * A subagent's thread. Codex runs each spawned agent as a thread of its own,
 * whose notifications carry its own threadId; they are shown as Claude shows a
 * subagent's: every event badged with the agent, kept under its spawn call.
 */
interface Child extends CardScope {
  readonly agent: { tag: string; call: string; key: string; boardId: string };
  readonly description: string;
  readonly prompt?: string;
  plans: number;
}

/** Subagent threads not yet tied to their spawn call: their notifications wait, up to these. */
const MAX_ORPHAN_THREADS = 16;
const MAX_ORPHAN_MESSAGES = 400;

// Codex v2 sends the task name with agent events but omits the prompt.
const CODEX_BOARD_INSTRUCTIONS = BOARD_INSTRUCTIONS +
  '\nWhen spawn_agent accepts task_name, include the board task and stage there too. Use taskid__stage__short_description in lowercase, replacing hyphens and spaces with underscores. For [task:app-update/Build] use app_update__build__check_apk. For a follow-up on a different task or stage, update the board assignment using the full agent path.';

/** The activity key of a subagent's thread. */
const agentKey = (thread: string): string => `agent:${thread}`;

/** What a runner has to know to go on where another left off. */
const KEPT = [
  'threadId', 'held', 'turnId', 'awaitingTurn', 'compacting', 'interruptWanted', 'finishedTurns', 'lastError', 'contextTokens', 'contextWindow',
  'threadTokens', 'limits', 'mcpStatus', 'currentModel', 'currentEffort', 'activeTools', 'children', 'orphans',
] as const;
const KEPT_TURN = ['message', 'thought', 'lastText', 'shown', 'finished', 'plans', 'tokensAtStart'] as const;

export class CodexRunner {
  private conn: AcpConnection | null = null;
  private threadId: string | null = null;
  private opening: Promise<AcpConnection> | null = null;
  /** Bumped by stop(), so a turn cut off on purpose is not reported as a failure. */
  private generation = 0;
  private readonly queue: Queued[] = [];
  /** Messages Codex would not steer into the live turn: they start the next one. */
  private held: CodexInput[][] = [];
  private pumping = false;
  /** The turn under way, once Codex has named it. */
  private turnId: string | null = null;
  /** A turn/start is in flight. */
  private startingTurn = false;
  /** A compaction was asked for and its turn has not started yet. */
  private awaitingTurn = false;
  private compacting = false;
  private interruptWanted = false;
  private readonly finishedTurns = new Set<string>();
  private turn = new TurnState();
  /** The last error Codex reported that it will not retry, for a turn that fails without one. */
  private lastError: Json | undefined;
  private contextTokens: number | undefined;
  private contextWindow: number | undefined;
  /** Tokens used by the thread so far, uncached, for this turn's share. */
  private threadTokens: number | undefined;
  private idleTimer: NodeJS.Timeout | null = null;
  /** Windows Codex last reported for this account, by window. */
  private readonly limits = new Map<string, CodexLimit>();
  /** MCP servers' startup states, as Codex reported them. */
  readonly mcpStatus = new Map<string, { status: string; error?: string }>();
  /** The model Codex says the thread runs. */
  currentModel: string | undefined;
  /** The reasoning effort Codex says the thread runs. */
  currentEffort: string | undefined;
  /** Live subagents and commands, by card id. */
  private readonly activeTools = new Map<string, string[]>();
  /** Subagents' threads, by thread id. */
  private readonly children = new Map<string, Child>();
  /** Notifications from threads not yet known to be a subagent's, by thread id, until its spawn call names it. */
  private readonly orphans = new Map<string, Array<[string, Json]>>();

  constructor(
    private readonly host: CodexHost,
    /**
     * How to start the app-server, asked each time one starts (so it runs
     * under the account the chat is on then); null when Codex is not installed.
     */
    private readonly command: () => CodexCommand | null,
    /** Installs Codex if it is missing; awaited before every start. */
    private readonly ensureInstalled?: () => Promise<void>,
    private readonly idleMs = CODEX_IDLE_MS,
  ) {}

  /** A turn is being sent, run, or waited for. */
  get running(): boolean {
    return this.turnId !== null || this.startingTurn || this.awaitingTurn || this.queue.length > 0 || this.held.length > 0;
  }

  /** Messages waiting for a turn. */
  get queued(): number {
    return this.queue.length + this.held.length;
  }

  /** A subagent is still at work, maybe after the turn that started it ended. */
  get agentsRunning(): boolean {
    for (const key of this.activeTools.keys()) if (key.startsWith('agent:')) return true;
    return false;
  }

  /** Is an app-server up for this chat? */
  get live(): boolean {
    return !!this.conn?.alive;
  }

  /** The account's windows as Codex last reported them. */
  get lastLimits(): CodexLimit[] {
    return [...this.limits.values()];
  }

  /**
   * Send a message. Into the live turn when there is one (Codex's turn/steer,
   * as a Claude or Gemini chat takes a message mid-turn), else as a new turn.
   * `build` runs when it is sent, so what it says about a lost thread is known.
   */
  send(build: () => CodexInput[]): void {
    this.clearIdle();
    this.queue.push({ kind: 'input', build });
    void this.pump();
  }

  /** Everything needed to go on from here in another process; null in the middle of something only this one can finish. */
  freeze(): Record<string, unknown> | null {
    if (!this.conn?.kept || !this.conn.alive || !this.threadId || this.opening || this.pumping || this.startingTurn || this.queue.length) return null;
    // An item matters until it is done: for an approval that only names it.
    const unfinished = (scope: CardScope): Map<string, Json> => new Map([...scope.items].filter(([, item]) => item.status === 'inProgress'));
    const children = new Map([...this.children].map(([id, c]) => [id, { ...c, items: unfinished(c) }]));
    const finishedTurns = new Set([...this.finishedTurns].slice(-20));
    return {
      ...fieldsOf(this, KEPT),
      ...fieldsOf({ children, finishedTurns }, ['children', 'finishedTurns']),
      nextId: this.conn.next,
      turn: { ...fieldsOf(this.turn, KEPT_TURN), ...fieldsOf({ items: unfinished(this.turn) }, ['items']) },
    };
  }

  /** The process, when it can outlive this one. */
  get kept(): EngineProcess | null {
    return this.conn?.kept ?? null;
  }

  /** Go on with a running app-server where the runner that froze this left off. */
  thaw(from: Record<string, unknown>, join: EngineProcess): void {
    setFields(this, KEPT, from);
    setFields(this.turn, [...KEPT_TURN, 'items'], from.turn as Record<string, unknown>);
    this.connect({ cmd: '', args: [] }, {}, { join, nextId: Number(from.nextId) });
    if (!this.running) this.armIdle();
  }

  /** Let go of the process without ending it. */
  letGo(): void {
    this.generation++;
    this.clearIdle();
    this.conn = null;
  }

  /** Compact the thread's context (thread/compact/start); it runs as a turn of its own. */
  compact(): void {
    this.clearIdle();
    this.queue.push({ kind: 'compact' });
    void this.pump();
  }

  /** Stop the turn under way (turn/interrupt); messages waiting for a turn are dropped. */
  cancel(): void {
    this.queue.length = 0;
    this.held.length = 0;
    this.host.cancelPermissions();
    if (this.turnId && this.conn && this.threadId) {
      this.conn.request('turn/interrupt', { threadId: this.threadId, turnId: this.turnId }).catch(() => undefined);
    } else if (this.startingTurn || this.awaitingTurn) {
      this.interruptWanted = true;
    }
  }

  /** Stop the app-server. The thread stays in the Codex home; the next send resumes it. */
  async stop(): Promise<void> {
    this.generation++;
    this.queue.length = 0;
    this.held.length = 0;
    this.turnId = null;
    this.startingTurn = false;
    this.awaitingTurn = false;
    this.compacting = false;
    this.interruptWanted = false;
    this.clearIdle();
    this.clearActiveTools();
    this.children.clear();
    this.orphans.clear();
    this.host.cancelPermissions();
    const conn = this.conn;
    this.conn = null;
    this.threadId = null;
    this.opening = null;
    await conn?.close();
  }

  private clearActiveTools(): void {
    if (this.activeTools.size === 0) return;
    this.activeTools.clear();
    this.host.toolsCleared?.();
  }

  /**
   * The turn is over: its commands are, too. A subagent is not: Codex runs it
   * on its own thread, which goes on after the turn that spawned it (as a
   * Claude background agent does), so it stays live until its thread ends.
   */
  private endTurnTools(): void {
    for (const key of [...this.activeTools.keys()]) if (!key.startsWith('agent:')) this.endActivity(key);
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
      // A subagent still working needs its app-server: asked again later.
      if (this.agentsRunning) return this.armIdle();
      this.host.log(`session ${this.host.meta.id} idle: stopping its Codex app-server`);
      void this.stop();
    }, this.idleMs);
    this.idleTimer.unref();
  }

  private async pump(): Promise<void> {
    if (this.pumping) return;
    this.pumping = true;
    this.clearIdle();
    const gen = this.generation;
    /** Waiting on Codex (a turn to be named, or to end): whatever does that pumps again. */
    let blocked = false;
    try {
      const conn = await this.ensureThread();
      while (this.queue.length && gen === this.generation && conn.alive) {
        if (this.startingTurn || this.awaitingTurn) {
          blocked = true; // resumed once the turn has a name
          break;
        }
        const head = this.queue[0];
        if (this.turnId) {
          if (head.kind === 'compact') {
            blocked = true; // after this turn
            break;
          }
          this.queue.shift();
          const input = head.build();
          try {
            await conn.request('turn/steer', { threadId: this.threadId, input, expectedTurnId: this.turnId });
          } catch (err) {
            if (!(err instanceof AcpError) || !conn.alive) throw err;
            // Not steerable (a compaction, or the turn just ended): it starts the next turn.
            this.held.push(input);
          }
          continue;
        }
        if (head.kind === 'compact') {
          this.queue.shift();
          await this.startCompaction(conn);
          continue;
        }
        const inputs: CodexInput[] = [];
        while (this.queue.length && this.queue[0].kind === 'input') {
          inputs.push(...(this.queue.shift() as Extract<Queued, { kind: 'input' }>).build());
        }
        await this.startTurn(conn, inputs);
      }
    } catch (err) {
      if (gen !== this.generation) return;
      const message = err instanceof Error ? err.message : String(err);
      this.queue.length = 0;
      this.held.length = 0;
      if (this.turnId === null && !this.awaitingTurn) {
        this.flush();
        this.clearActiveTools();
        this.host.turnFailed({ message, kind: classifyCodexError({ message }), resetAt: codexResetAt(this.lastLimits), opening: !this.threadId });
        this.armIdle();
      }
    } finally {
      this.pumping = false;
      if (!blocked && this.queue.length && gen === this.generation && !this.startingTurn && !this.awaitingTurn) void this.pump();
    }
  }

  private newTurn(): void {
    this.turn = new TurnState();
    this.turn.tokensAtStart = this.threadTokens;
    this.lastError = undefined;
  }

  private async startTurn(conn: AcpConnection, input: CodexInput[]): Promise<void> {
    const meta = this.host.meta;
    const policy = codexPolicy(meta.permissionMode, meta.autoApprove);
    this.newTurn();
    this.startingTurn = true;
    const gen = this.generation;
    try {
      const res = await conn.request('turn/start', {
        threadId: this.threadId,
        input,
        approvalPolicy: policy.approvalPolicy,
        sandboxPolicy: policy.sandboxPolicy,
        ...(meta.codexModel ? { model: meta.codexModel } : {}),
        ...(meta.codexEffort ? { effort: meta.codexEffort } : {}),
        // Readable reasoning, as a Claude chat asks for summarized thinking.
        summary: 'auto',
      });
      if (gen !== this.generation) return;
      const id = str(obj(res.turn)?.id);
      if (id && !this.turnId && !this.finishedTurns.has(id)) this.turnId = id;
    } finally {
      if (gen === this.generation) this.startingTurn = false;
    }
    this.afterStart();
  }

  private async startCompaction(conn: AcpConnection): Promise<void> {
    this.newTurn();
    this.compacting = true;
    this.awaitingTurn = true;
    try {
      await conn.request('thread/compact/start', { threadId: this.threadId });
    } catch (err) {
      this.awaitingTurn = false;
      this.compacting = false;
      throw err;
    }
  }

  /** A turn now has its name: an interrupt asked for while it had none is sent. */
  private afterStart(): void {
    if (this.interruptWanted && this.turnId && this.conn && this.threadId) {
      this.interruptWanted = false;
      this.conn.request('turn/interrupt', { threadId: this.threadId, turnId: this.turnId }).catch(() => undefined);
    }
  }

  private async ensureThread(): Promise<AcpConnection> {
    if (this.conn?.alive && this.threadId) return this.conn;
    if (!this.opening) {
      this.opening = this.open().finally(() => {
        this.opening = null;
      });
    }
    return this.opening;
  }

  private threadParams(cwd: string): Json {
    const meta = this.host.meta;
    const policy = codexPolicy(meta.permissionMode, meta.autoApprove);
    const servers = this.host.mcpServers?.() ?? {};
    return {
      cwd,
      approvalPolicy: policy.approvalPolicy,
      sandbox: policy.sandbox,
      config: codexThreadConfig(servers),
      ...(BOARD_SERVER in servers ? { developerInstructions: CODEX_BOARD_INSTRUCTIONS } : {}),
      ...(meta.codexModel ? { model: meta.codexModel } : {}),
    };
  }

  /**
   * Reopen a thread. An app-server still letting go of it (the account the
   * chat just left) holds its writer lock for a moment, so that is waited out.
   */
  private async resume(conn: AcpConnection, threadId: string, params: Json): Promise<Json> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await conn.request('thread/resume', { threadId, excludeTurns: true, ...params });
      } catch (err) {
        if (!(err instanceof AcpError) || !/active writer/i.test(err.message) || attempt >= WRITER_RETRIES || !conn.alive) throw err;
        await new Promise((r) => setTimeout(r, WRITER_RETRY_MS));
      }
    }
  }

  private connect(command: AcpCommand, env: NodeJS.ProcessEnv, kept?: AcpProcess): AcpConnection {
    const meta = this.host.meta;
    const conn: AcpConnection = new AcpConnection(
      command,
      this.host.workingDirectory(),
      {
        notification: (method, params) => {
          if (this.conn !== conn) return;
          this.onNotification(method, params);
        },
        request: (method, params) => {
          if (this.conn !== conn) return Promise.reject(new Error('stale'));
          this.host.touch();
          return this.onServerRequest(method, params);
        },
        exit: (code, signal) => {
          if (this.conn !== conn) return;
          this.host.log(`session ${meta.id} Codex exited (code ${String(code)}, signal ${String(signal)})`);
          const wasRunning = this.turnId !== null || this.awaitingTurn;
          this.conn = null;
          this.threadId = null;
          this.turnId = null;
          this.awaitingTurn = false;
          this.compacting = false;
          this.held.length = 0;
          this.host.cancelPermissions();
          this.flush();
          this.clearActiveTools();
          this.children.clear();
          this.orphans.clear();
          if (wasRunning) {
            // Whatever was awaiting Codex for this turn is moot: it is reported once, here.
            this.generation++;
            this.queue.length = 0;
            this.host.turnFailed({
              message: `Codex stopped${code !== null ? ` (exit ${code})` : signal ? ` (${signal})` : ''}`,
              kind: 'other',
            });
          }
        },
      },
      env,
      'Codex',
      kept,
    );
    this.conn = conn;
    return conn;
  }

  private async open(): Promise<AcpConnection> {
    const meta = this.host.meta;
    const cwd = this.host.workingDirectory();
    await this.ensureInstalled?.();
    const command = this.command();
    if (!command) throw new Error('Codex is not installed on this server');
    // A home signed in since the last sync gets the shared thread store before its first thread.
    const home = command.env.CODEX_HOME;
    if (home && !command.env.CODEX_SQLITE_HOME) shareCodexThreads(codexSharedHome(), [home], (m) => this.host.log(m));
    const conn = this.connect(
      { cmd: command.command, args: command.args },
      {
        ...command.env,
        // Every account's home keeps its threads' index in the default home, so a chat moved to another account reopens its thread.
        CODEX_SQLITE_HOME: command.env.CODEX_SQLITE_HOME ?? codexSharedHome(),
        CLAUDE_PERSIST_SESSION: meta.id,
      },
      this.host.startEngine && { start: (cmd, dir, env) => this.host.startEngine!(cmd, dir, env) },
    );
    this.contextTokens = undefined;
    this.contextWindow = undefined;
    this.threadTokens = undefined;
    await conn.request('initialize', {
      clientInfo: { name: 'claude_persist', title: 'Claude Persist', version: process.env.CLAUDE_PERSIST_VERSION ?? '0' },
      capabilities: { experimentalApi: true, requestAttestation: false },
    });
    conn.notify('initialized');
    const params = this.threadParams(cwd);
    let opened: Json | undefined;
    const previous = meta.codexThreadId;
    if (previous && meta.codexForkPending) {
      // A fork's first turn: branch the original's thread, leaving it as it was.
      try {
        const forked = await conn.request('thread/fork', { threadId: previous, excludeTurns: true, ...params });
        const id = str(obj(forked.thread)?.id);
        if (!id) throw new AcpError('Codex did not name the forked thread', null);
        opened = forked;
        meta.codexThreadId = id;
      } catch (err) {
        if (!(err instanceof AcpError) || !conn.alive) throw err;
        this.host.log(`session ${meta.id} could not fork Codex thread ${previous}: ${err.message}`);
        delete meta.codexThreadId;
        this.host.contextLost(previous, 'fork');
      }
      delete meta.codexForkPending;
      this.host.metaChanged();
    } else if (previous) {
      try {
        opened = await this.resume(conn, previous, params);
      } catch (err) {
        if (!(err instanceof AcpError) || !conn.alive) throw err;
        this.host.log(`session ${meta.id} could not reopen Codex thread ${previous}: ${err.message}`);
        delete meta.codexThreadId;
        this.host.metaChanged();
        this.host.contextLost(previous, 'reopen');
      }
    }
    if (!opened) {
      const started = await conn.request('thread/start', params);
      const id = str(obj(started.thread)?.id);
      if (!id) throw new Error('Codex did not start a thread');
      opened = started;
      meta.codexThreadId = id;
      // A new thread has used nothing yet; a reopened one's total is unknown until its first turn reports.
      this.threadTokens = 0;
      this.host.metaChanged();
    }
    this.threadId = meta.codexThreadId ?? null;
    this.currentModel = str(opened.model) ?? str(obj(opened.thread)?.model);
    this.currentEffort = str(opened.reasoningEffort) ?? undefined;
    void conn
      .request('model/list', {})
      .then((res) => {
        const models = codexModelsFrom(res.data);
        if (models.length) this.host.models?.(models);
      })
      .catch(() => undefined);
    return conn;
  }

  // ------------------------------------------------------------ streaming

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

  private ours(params: Json): boolean {
    const thread = str(params.threadId);
    return !thread || thread === this.threadId;
  }

  private onNotification(method: string, params: Json): void {
    if (method === 'account/rateLimits/updated') {
      for (const l of codexLimitsFrom(params.rateLimits)) this.limits.set(l.window, l);
      this.host.rateLimits?.(params.rateLimits, this.lastLimits);
      return;
    }
    if (method === 'mcpServer/startupStatus/updated') {
      const name = str(params.name);
      if (name) this.mcpStatus.set(name, { status: str(params.status) ?? 'unknown', ...(str(params.error) ? { error: str(params.error) } : {}) });
      return;
    }
    // Any sign of life counts, a subagent's thread's included: the main turn may be waiting on it.
    this.host.touch();
    // A child contributes to this chat’s throughput but never to the parent context.
    if (method === 'thread/tokenUsage/updated') {
      const usage = obj(params.tokenUsage);
      const last = obj(usage?.last);
      const total = num(obj(usage?.total)?.totalTokens);
      if (last) this.host.tokens?.({
        inputTokens: Math.max(0, (num(last.inputTokens) ?? 0) - (num(last.cachedInputTokens) ?? 0)),
        cachedReadTokens: num(last.cachedInputTokens),
        outputTokens: num(last.outputTokens),
      }, total ? `codex:${params.threadId}:${params.turnId}:${total}` : undefined);
    }
    if (!this.ours(params)) {
      this.onChildNotification(method, params);
      return;
    }
    switch (method) {
      case 'turn/started': {
        const id = str(obj(params.turn)?.id);
        if (id && !this.turnId && !this.finishedTurns.has(id)) {
          if (!this.startingTurn && !this.awaitingTurn) this.newTurn();
          this.turnId = id;
          this.awaitingTurn = false;
          this.afterStart();
          if (this.queue.length) void this.pump();
        }
        return;
      }
      case 'turn/completed': {
        const turn = obj(params.turn);
        const id = str(turn?.id);
        if (!turn || !id || this.finishedTurns.has(id)) return;
        if (this.turnId !== null && this.turnId !== id) return;
        this.finishTurn(id, turn);
        return;
      }
      case 'item/started':
        this.onItem(obj(params.item), false);
        return;
      case 'item/completed':
        this.onItem(obj(params.item), true);
        return;
      case 'item/agentMessage/delta': {
        const delta = str(params.delta);
        if (!delta) return;
        if (this.turn.thought) this.flushThought();
        this.turn.message += delta;
        this.host.delta(delta);
        return;
      }
      case 'item/reasoning/summaryTextDelta':
      case 'item/reasoning/textDelta': {
        const delta = str(params.delta);
        if (!delta) return;
        if (this.turn.message) this.flushMessage();
        this.turn.thought += delta;
        this.host.thinkingDelta(delta);
        return;
      }
      case 'item/reasoning/summaryPartAdded':
        if (this.turn.thought) {
          this.turn.thought += '\n\n';
          this.host.thinkingDelta('\n\n');
        }
        return;
      case 'turn/plan/updated': {
        const plan = Array.isArray(params.plan) ? params.plan : [];
        const id = `${str(params.turnId) ?? 'turn'}-plan-${this.turn.plans++}`;
        this.flush();
        this.host.append({ type: 'tool_use', toolUseId: id, toolName: 'TodoWrite', input: planAsTodos(plan, str(params.explanation)) });
        this.host.append({ type: 'tool_result', toolUseId: id, summary: 'Updated the plan', isError: false });
        return;
      }
      case 'thread/name/updated': {
        const name = str(params.threadName)?.trim();
        if (name) this.host.retitle(name);
        return;
      }
      case 'thread/tokenUsage/updated': {
        const usage = obj(params.tokenUsage);
        const last = obj(usage?.last);
        const total = obj(usage?.total);
        const lastTotal = num(last?.totalTokens);
        if (lastTotal !== undefined) this.contextTokens = lastTotal;
        const window = num(usage?.modelContextWindow);
        if (window !== undefined) this.contextWindow = window;
        if (total) this.threadTokens = (num(total.inputTokens) ?? 0) - (num(total.cachedInputTokens) ?? 0) + (num(total.outputTokens) ?? 0);
        return;
      }
      case 'thread/settings/updated': {
        const s = obj(params.threadSettings);
        if (str(s?.model)) this.currentModel = str(s?.model);
        if (s && 'effort' in s) this.currentEffort = str(s.effort);
        return;
      }
      case 'model/rerouted':
        this.host.log(`session ${this.host.meta.id} Codex rerouted ${String(params.fromModel)} -> ${String(params.toModel)}`);
        if (str(params.toModel)) this.currentModel = str(params.toModel);
        return;
      case 'error': {
        if (params.willRetry === true) return;
        this.lastError = obj(params.error);
        return;
      }
      default:
        return;
    }
  }

  private finishTurn(id: string, turn: Json): void {
    this.finishedTurns.add(id);
    this.turnId = null;
    this.awaitingTurn = false;
    this.interruptWanted = false;
    const compacting = this.compacting;
    this.compacting = false;
    this.flush();
    this.endTurnTools();
    // Threads never tied to a spawn call by now never will be.
    this.orphans.clear();
    const status = str(turn.status);
    if (status === 'failed') {
      const error = obj(turn.error) ?? this.lastError ?? { message: 'Codex failed' };
      this.queue.length = 0;
      this.held.length = 0;
      this.host.turnFailed({
        message: str(error.message) ?? 'Codex failed',
        kind: classifyCodexError(error),
        resetAt: codexResetAt(this.lastLimits),
      });
      this.armIdle();
      return;
    }
    const start = this.turn.tokensAtStart;
    const turnTokens = this.threadTokens !== undefined && start !== undefined ? this.threadTokens - start : undefined;
    this.host.turnEnded({
      stopReason: status === 'interrupted' ? 'cancelled' : compacting ? 'compacted' : 'end_turn',
      text: this.turn.lastText,
      ...(this.contextTokens !== undefined ? { contextTokens: this.contextTokens } : {}),
      ...(this.contextWindow !== undefined ? { contextWindow: this.contextWindow } : {}),
      ...(turnTokens ? { turnTokens } : {}),
      ...(num(turn.durationMs) !== undefined ? { durationMs: num(turn.durationMs) } : {}),
    });
    if (this.held.length) {
      const next = this.held.splice(0).flat();
      this.queue.unshift({ kind: 'input', build: () => next });
    }
    if (this.queue.length) void this.pump();
    else this.armIdle();
  }

  /** Append an event a scope produced: a subagent's badged with it and kept under its spawn call. */
  private emit(event: ChatEvent, scope: CardScope): void {
    if (scope.agent) this.host.append({ ...event, agent: scope.agent.tag } as ChatEvent, scope.agent.call);
    else this.host.append(event);
  }

  private showTools(item: Json, scope: CardScope = this.turn): CodexShownTool[] {
    const tools = codexItemTools(item);
    for (const t of tools) {
      if (scope.shown.has(t.id)) continue;
      scope.shown.add(t.id);
      this.emit({ type: 'tool_use', toolUseId: t.id, toolName: t.toolName, input: t.input }, scope);
      if (scope.agent) this.host.agentProgress?.(scope.agent.boardId, t.toolName);
    }
    return tools;
  }

  private onItem(item: Json | undefined, completed: boolean): void {
    const id = str(item?.id);
    if (!item || !id) return;
    switch (item.type) {
      case 'agentMessage': {
        if (!completed) return;
        if (this.turn.thought) this.flushThought();
        const text = typeof item.text === 'string' && item.text.trim() ? item.text : this.turn.message;
        this.turn.message = '';
        if (text.trim()) {
          this.turn.lastText = text;
          this.host.append({ type: 'assistant_text', text });
        }
        return;
      }
      case 'reasoning': {
        if (!completed) return;
        if (this.turn.message) this.flushMessage();
        const text = reasoningText(item) || this.turn.thought;
        this.turn.thought = '';
        if (text.trim()) this.host.append({ type: 'thinking', text: text.trim() });
        return;
      }
      case 'plan': {
        if (!completed) return;
        this.flush();
        this.showPlan(item, this.turn);
        return;
      }
      default:
        break;
    }
    if (SILENT_ITEMS.has(item.type as string)) {
      this.subAgentActivity(item, this.turn);
      return;
    }
    this.flush();
    this.toolItem(item, id, completed, this.turn);
  }

  /** A tool call's card, its result once done, and what it starts or ends. */
  private toolItem(item: Json, id: string, completed: boolean, scope: CardScope): void {
    scope.items.set(id, item);
    // A search is announced before its query is known: shown once it is, as Claude's card always has one.
    if (!completed && item.type === 'webSearch') return;
    const tools = this.showTools(item, scope);
    if (!completed) {
      // A subagent's commands are part of its work, not the chat's own.
      if (!scope.agent) this.startActivity(item, id);
      return;
    }
    tools.forEach((t, i) => {
      if (scope.finished.has(t.id)) return;
      scope.finished.add(t.id);
      const { summary, isError } = codexItemResult(item, i);
      this.emit({ type: 'tool_result', toolUseId: t.id, summary, isError }, scope);
    });
    this.endActivity(id);
    if (item.type === 'collabAgentToolCall') this.collabDone(item);
  }

  /** A plan written in plan mode: Claude's ExitPlanMode card. */
  private showPlan(item: Json, scope: CardScope): void {
    const text = str(item.text);
    const id = str(item.id);
    if (!text || !id) return;
    this.emit({ type: 'tool_use', toolUseId: id, toolName: 'ExitPlanMode', input: { plan: text } }, scope);
    this.emit({ type: 'tool_result', toolUseId: id, summary: 'Plan ready', isError: false }, scope);
  }

  private startActivity(item: Json, id: string): void {
    if (item.type !== 'commandExecution') return;
    const description = str(item.command) ?? 'Command';
    const items: CodexToolActivityItem[] = [{ id, kind: 'command', description, prompt: description }];
    this.activeTools.set(id, [id]);
    this.host.toolActivity?.({ state: 'running', callId: id, items });
  }

  private endActivity(callId: string): void {
    const itemIds = this.activeTools.get(callId);
    if (!itemIds) return;
    this.activeTools.delete(callId);
    this.host.toolActivity?.({ state: 'ended', callId, itemIds });
  }

  /** A subagent at work: in the live list, and on the board under the task its prompt names. */
  private startAgent(child: Child): void {
    if (this.activeTools.has(child.agent.key)) return;
    const items: CodexToolActivityItem[] = [
      { id: child.agent.boardId, kind: 'agent', description: child.description, ...(child.prompt ? { prompt: child.prompt } : {}), call: child.agent.call },
    ];
    this.activeTools.set(child.agent.key, [child.agent.boardId]);
    this.host.toolActivity?.({ state: 'running', callId: child.agent.key, items });
  }

  /** A subagent's thread, known from here on as the one `call` spawned; what it already said is shown now. */
  private adopt(thread: string, call: string, prompt: string | undefined, description?: string, boardId = agentKey(thread)): Child {
    const known = this.children.get(thread);
    if (known) return known;
    const what = description ?? agentHeadline(prompt) ?? 'Subagent';
    const child: Child = {
      agent: { tag: agentTag(what, call), call, key: agentKey(thread), boardId },
      description: what,
      ...(prompt ? { prompt } : {}),
      shown: new Set(),
      finished: new Set(),
      items: new Map(),
      plans: 0,
    };
    this.children.set(thread, child);
    this.startAgent(child);
    const waiting = this.orphans.get(thread);
    this.orphans.delete(thread);
    for (const [method, params] of waiting ?? []) this.onChildNotification(method, params);
    return child;
  }

  /** A spawned agent goes on after its spawn call: tracked by its thread until Codex says it is done. */
  private collabDone(item: Json): void {
    const receivers = (Array.isArray(item.receiverThreadIds) ? item.receiverThreadIds : []).filter((r): r is string => typeof r === 'string');
    const id = str(item.id);
    if (item.tool === 'spawnAgent' && item.status === 'completed' && id) {
      for (const thread of receivers) this.adopt(thread, id, str(item.prompt));
    }
    const states = obj(item.agentsStates) ?? {};
    for (const [thread, state] of Object.entries(states)) {
      const status = str(obj(state)?.status);
      if (status && status !== 'running' && status !== 'pendingInit') this.endActivity(agentKey(thread));
    }
    if (item.tool === 'closeAgent' || item.tool === 'interruptAgent') for (const thread of receivers) this.endActivity(agentKey(thread));
  }

  /** Codex's newer agents report themselves as items (multi_agent_v2); an older one is told by its thread. */
  private subAgentActivity(item: Json, scope: CardScope): void {
    if (item.type !== 'subAgentActivity') return;
    const thread = str(item.agentThreadId);
    if (!thread) return;
    if (item.kind === 'completed' || item.kind === 'interrupted') {
      this.endActivity(agentKey(thread));
      return;
    }
    const known = this.children.get(thread);
    if (known) {
      // The completed half of a started item can arrive after the child finished.
      if (item.kind === 'interacted') this.startAgent(known);
      return;
    }
    // multi_agent_v2 exposes the path but no spawn prompt. Use the same
    // Agent card and result as a legacy spawn, before replaying early steps.
    if (scope === this.turn) this.flush();
    const path = str(item.agentPath);
    const name = path?.split('/').pop() || 'Subagent';
    const tagged = /^([a-z0-9][a-z0-9_-]{0,39}?)__([a-z0-9_-]{1,40}?)__(.+)$/i.exec(name);
    const description = (tagged?.[3] ?? name).replaceAll('_', ' ');
    const prompt = tagged ? `[task:${tagged[1].replaceAll('_', '-')}/${tagged[2].replaceAll('_', ' ')}] ${description}` : description;
    const id = str(item.id) ?? agentKey(thread);
    const spawn = { type: 'collabAgentToolCall', tool: 'spawnAgent', id, status: 'completed', prompt,
      model: item.model, reasoningEffort: item.reasoningEffort, receiverThreadIds: [path ?? agentKey(thread)] };
    this.showTools(spawn, scope);
    scope.finished.add(id);
    this.emit({ type: 'tool_result', toolUseId: id, ...codexItemResult(spawn, 0) }, scope);
    this.adopt(thread, id, prompt, description, path);
  }

  /** What a subagent's thread said: its steps as the chat's, badged with it. Nothing of it streams, as with Claude's. */
  private onChildNotification(method: string, params: Json): void {
    const thread = str(params.threadId);
    if (!thread) return;
    const child = this.children.get(thread);
    if (!child) {
      if (!method.startsWith('item/') && !method.startsWith('turn/')) return;
      if (!this.orphans.has(thread) && this.orphans.size >= MAX_ORPHAN_THREADS) return;
      const waiting = this.orphans.get(thread) ?? [];
      if (waiting.length < MAX_ORPHAN_MESSAGES) waiting.push([method, params]);
      this.orphans.set(thread, waiting);
      return;
    }
    switch (method) {
      case 'turn/started':
        // Given more to do (sendInput, followupTask): at work again.
        this.startAgent(child);
        return;
      case 'turn/completed':
        this.endActivity(child.agent.key);
        return;
      case 'turn/plan/updated': {
        const id = `${child.agent.key}-plan-${child.plans++}`;
        this.emit({ type: 'tool_use', toolUseId: id, toolName: 'TodoWrite', input: planAsTodos(Array.isArray(params.plan) ? params.plan : [], str(params.explanation)) }, child);
        this.emit({ type: 'tool_result', toolUseId: id, summary: 'Updated the plan', isError: false }, child);
        return;
      }
      case 'item/started':
      case 'item/completed': {
        const item = obj(params.item);
        const id = str(item?.id);
        if (!item || !id) return;
        const completed = method === 'item/completed';
        switch (item.type) {
          case 'agentMessage': {
            const text = typeof item.text === 'string' ? item.text : '';
            if (completed && text.trim()) this.emit({ type: 'assistant_text', text }, child);
            return;
          }
          case 'reasoning': {
            const text = completed ? reasoningText(item) : '';
            if (text) this.emit({ type: 'thinking', text }, child);
            return;
          }
          case 'plan':
            if (completed) this.showPlan(item, child);
            return;
          default:
            if (SILENT_ITEMS.has(item.type as string)) {
              this.subAgentActivity(item, child);
              return;
            }
            this.toolItem(item, id, completed, child);
        }
        return;
      }
      default:
        return;
    }
  }

  // ------------------------------------------------------------ approvals

  private async decide(kind: CodexApprovalKind, toolName: string, input: Json, readOnly?: boolean): Promise<boolean> {
    const meta = this.host.meta;
    if (kind === 'mcp' && macAllows(toolName, meta.permissionMode)) return true;
    const route = codexApprovalRoute(kind, meta.permissionMode, meta.autoApprove, readOnly);
    if (route === 'allow') return true;
    if (route === 'deny') return false;
    return this.host.askPermission(toolName, input);
  }

  /** The card an approval is about, shown first in case Codex asks before announcing the item. */
  private cardFor(itemId: string | undefined, fallback: Json, thread?: unknown): { toolName: string; input: Json } {
    // A subagent's approval is about its own card.
    const scope: CardScope = (typeof thread === 'string' && this.children.get(thread)) || this.turn;
    const known = itemId ? scope.items.get(itemId) : undefined;
    const item = known ?? fallback;
    if (scope === this.turn) this.flush();
    if (itemId) scope.items.set(itemId, item);
    const tools = this.showTools(item, scope);
    if (tools.length > 1) {
      return { toolName: tools[0].toolName, input: { ...tools[0].input, files: tools.map((t) => t.input.file_path).filter(Boolean) } };
    }
    return tools[0] ?? { toolName: 'tool', input: fallback };
  }

  private async onServerRequest(method: string, params: Json): Promise<unknown> {
    switch (method) {
      case 'item/commandExecution/requestApproval': {
        const itemId = str(params.itemId);
        const fallback: Json = {
          type: 'commandExecution',
          id: itemId ?? 'approval',
          command: str(params.command) ?? '',
          cwd: params.cwd,
          commandActions: params.commandActions ?? [],
        };
        const card = this.cardFor(itemId, fallback, params.threadId);
        const readOnly = codexReadOnlyCommand(params.command, params.commandActions);
        const allow = await this.decide('command', card.toolName, { ...card.input, ...(str(params.reason) ? { reason: params.reason } : {}) }, readOnly);
        return { decision: allow ? 'accept' : 'decline' };
      }
      case 'item/fileChange/requestApproval': {
        const itemId = str(params.itemId);
        const card = this.cardFor(itemId, { type: 'fileChange', id: itemId ?? 'approval', changes: [] }, params.threadId);
        const allow = await this.decide('fileChange', card.toolName, { ...card.input, ...(str(params.reason) ? { reason: params.reason } : {}) });
        return { decision: allow ? 'accept' : 'decline' };
      }
      case 'item/permissions/requestApproval': {
        const requested = obj(params.permissions) ?? {};
        const allow = await this.decide('permissions', 'Sandbox', {
          description: str(params.reason) ?? 'Codex asks for more access than its sandbox gives',
          ...requested,
        });
        const granted: Json = {};
        if (allow) for (const [k, v] of Object.entries(requested)) if (v !== null && v !== undefined) granted[k] = v;
        return { permissions: granted, scope: 'turn' };
      }
      case 'item/tool/requestUserInput': {
        const raw = (Array.isArray(params.questions) ? params.questions : []).map(obj).filter((q): q is Json => !!q);
        const questions: CodexQuestion[] = raw.map((q) => ({
          question: str(q.question) ?? '',
          header: str(q.header) ?? '',
          multiSelect: false,
          options: (Array.isArray(q.options) ? q.options : [])
            .map(obj)
            .filter((o): o is Json => !!o && typeof o.label === 'string')
            .map((o) => ({ label: o.label as string, ...(str(o.description) ? { description: o.description as string } : {}) })),
        }));
        const answers = questions.length && this.host.askQuestions ? await this.host.askQuestions(questions) : null;
        const out: Json = {};
        if (answers) {
          raw.forEach((q, i) => {
            const a = answers[questions[i].question];
            if (typeof a === 'string' && str(q.id)) out[q.id as string] = { answers: [a] };
          });
        }
        return { answers: out };
      }
      case 'mcpServer/elicitation/request': {
        const server = str(params.serverName) ?? 'mcp';
        const message = str(params.message) ?? '';
        const mode = str(params.mode) ?? 'form';
        const fields = obj(obj(params.requestedSchema)?.properties) ?? {};
        if (mode !== 'url' && Object.keys(fields).length === 0) {
          // A plain "may I?": the chat's permission mode decides, as for a tool. Codex asks
          // this way before an MCP tool runs, naming it: the card is that tool's, as on Claude.
          const meta = obj(params._meta);
          const tool = meta?.codex_approval_kind === 'mcp_tool_call' ? str(meta.tool_name) : undefined;
          const allow = tool
            ? await this.decide('mcp', `mcp__${server}__${tool}`, { ...(obj(meta?.tool_params) ?? {}) })
            : await this.decide('mcp', `mcp__${server}`, { message });
          return allow ? { action: 'accept', content: {}, _meta: null } : { action: 'decline', content: null, _meta: null };
        }
        if (!this.host.elicit) return { action: 'decline', content: null, _meta: null };
        this.flush();
        const answer = await this.host.elicit({ serverName: server, message, mode, requestedSchema: params.requestedSchema, ...(str(params.url) ? { url: str(params.url) } : {}) });
        // A page to open has nothing to send back; a form sends what was filled in.
        return { action: answer.action, content: answer.action === 'accept' && mode !== 'url' ? (answer.content ?? {}) : null, _meta: null };
      }
      case 'execCommandApproval':
      case 'applyPatchApproval': {
        const isPatch = method === 'applyPatchApproval';
        const command = Array.isArray(params.command) ? params.command.join(' ') : str(params.command) ?? '';
        const allow = await this.decide(isPatch ? 'fileChange' : 'command', isPatch ? 'Edit' : 'Bash', isPatch ? { file_path: Object.keys(obj(params.fileChanges) ?? {})[0] ?? '' } : { command });
        return { decision: allow ? 'approved' : { denied: { rejection: 'The person declined.' } } };
      }
      default:
        throw new Error(`unsupported: ${method}`);
    }
  }
}

/**
 * The models Codex offers this account, asked of a short-lived app-server
 * (`model/list` needs no thread and costs no usage). Empty when Codex will not
 * answer within `timeoutMs`.
 */
export async function fetchCodexModels(command: CodexCommand, cwd: string, timeoutMs = 20_000): Promise<EngineModel[]> {
  const conn = new AcpConnection({ cmd: command.command, args: command.args }, cwd, { notification: () => undefined, request: () => Promise.reject(new Error('unsupported')), exit: () => undefined }, command.env, 'Codex');
  let timer: NodeJS.Timeout | undefined;
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('Codex did not list its models in time')), timeoutMs);
      timer.unref();
    });
    const ask = (async () => {
      await conn.request('initialize', {
        clientInfo: { name: 'claude_persist', title: 'Claude Persist', version: process.env.CLAUDE_PERSIST_VERSION ?? '0' },
        capabilities: { experimentalApi: true, requestAttestation: false },
      });
      conn.notify('initialized');
      return codexModelsFrom((await conn.request('model/list', {})).data);
    })();
    return await Promise.race([ask, timeout]);
  } catch {
    return [];
  } finally {
    if (timer) clearTimeout(timer);
    await conn.close();
  }
}
