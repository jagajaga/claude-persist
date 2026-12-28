import fs from 'node:fs';
import { ENGINE_STATE, fieldsOf, setFields, type EngineProcess, type EngineProcessOptions, type EngineRef } from './engines.js';
import type { EngineStart } from './keeper.js';
import { randomUUID } from 'node:crypto';
import { query, type Options, type SpawnedProcess, type SpawnOptions } from '@anthropic-ai/claude-agent-sdk';
import { LiveAgents, describeWork, taskRef } from './liveAgents.js';
import type {
  Attachment,
  AgentLog,
  AttachmentRef,
  ChatActivity,
  CodexLimit,
  ChatEvent,
  Engine,
  EngineModel,
  McpPanel,
  PersistedEvent,
  RateLimits,
  SessionStatus,
} from '@claude-persist/shared';
import type { SessionMeta } from './registry.js';
import { pendingTurnPath, sessionLogPath } from './paths.js';
import { ROTATE_THRESHOLD, allLogFiles, loadTailAndCount, readRange, rotateActiveLog } from './logStore.js';
import { accountsStore, ensureSdkTranscript, sdkTranscriptExists, transcriptFiles } from './accounts.js';
import { originalCall } from './agentCalls.js';
import { codexSlash } from './codexSlash.js';
import { elicitationContent, elicitationForm, elicitationUrlQuestion, type FormContent } from './elicitation.js';
import type { Running } from './taskWork.js';
import {
  AGENT_ACTIVE_MS,
  type AgentActivity,
  activeAgents,
  agentDescription,
  agentTag,
  pruneAgents,
  tasksFromLevelSignal,
} from './agents.js';
import { NO_CLAUDE_MESSAGE, claudeExecutable } from './claudeExecutable.js';
import os from 'node:os';
import path from 'node:path';
import {
  clearsHistory,
  composeTitle,
  decideRename,
  generateTitle,
  namingWindow,
  pickExchanges,
  projectTag,
  rememberTitle,
  sessionBranches,
  sessionIssue,
  sessionVocabulary,
  titleIsDue,
  withoutTag,
} from './titler.js';
import { incidentNotice } from './statusPage.js';
import type { AcpCommand } from './acp.js';
import { GeminiRunner, type AcpBlock, type GeminiHost, type GeminiToolActivity, type GeminiTurnEnd } from './geminiRunner.js';
import { CodexRunner, type CodexHost, type CodexInput, type CodexTurnFailure } from './codexRunner.js';
import type { CodexCommand } from './codexServer.js';
import { BOARD_SERVER } from './boardMcp.js';
import { MAC_SERVER } from './macMcp.js';
import { codexPanel, geminiPanel, isMcpCommand, listServers, panel, summarize as summarizeMcp, type McpControl } from './mcpPanel.js';
import { splitGeminiModelId } from './gemini.js';
import { ENGINE_NAMES, buildHandoff } from './handoff.js';
import type { StatusIncident } from './statusPage.js';
import { friendlyError, isSetupFailure, needsSignIn } from './errorHints.js';
import {
  MAX_ATTEMPTS,
  MAX_OVERLOAD_ATTEMPTS,
  LAUNCH_RETRY_MS,
  MAX_LAUNCH_ATTEMPTS,
  OVERLOAD_RETRY_MS,
  STATUS_POLL_MS,
  isLaunchFailure,
  isOverloadNotice,
  RESTART_RESUME_MS,
  STALL_MS,
  STALL_RETRY_MS,
  RESUME_MESSAGE,
  isLimitNotice,
  planRetry,
  windowsLookLimited,
} from './limits.js';

/**
 * Recent events kept resident per session. Larger than
 * DEFAULT_REPLAY_LIMIT (see main.ts) so a normal attach is served entirely
 * from memory; only a deliberate "load earlier" past this window touches
 * disk.
 */
/** How a card answered by a stopped turn rather than the person is settled. */
const STOPPED = 'Stopped.';

const MAX_TAIL = 1000;
/** Events kept for each agent, and how many agents. */
const MAX_AGENT_EVENTS = 600;
const MAX_AGENT_LOGS = 80;

/**
 * Push-based AsyncIterable used as the SDK's streaming prompt input. The
 * query() loop pulls from it; sendMessage() pushes into it. It never ends on
 * its own — the session stays open across turns until close() is called.
 */
class InputQueue<T> implements AsyncIterable<T> {
  private buffer: T[] = [];
  private waiters: Array<(r: IteratorResult<T>) => void> = [];
  private closed = false;

  push(item: T): void {
    const waiter = this.waiters.shift();
    if (waiter) waiter({ value: item, done: false });
    else this.buffer.push(item);
  }

  close(): void {
    this.closed = true;
    for (const waiter of this.waiters.splice(0)) {
      waiter({ value: undefined as never, done: true });
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: (): Promise<IteratorResult<T>> => {
        if (this.buffer.length > 0) {
          return Promise.resolve({ value: this.buffer.shift() as T, done: false });
        }
        if (this.closed) {
          return Promise.resolve({ value: undefined as never, done: true });
        }
        return new Promise((resolve) => this.waiters.push(resolve));
      },
    };
  }
}

/** Task board MCP calls stay on the board, never as tool noise in the chat transcript. */
function isBoardToolName(toolName: string): boolean {
  return toolName.startsWith(`mcp__${BOARD_SERVER}__`) || toolName.startsWith(`mcp_${BOARD_SERVER}_`);
}

/** "Bash: docker rm -f x", short enough for one line in the chat. */
export function autoApprovedLine(toolName: string, input: Record<string, unknown> | undefined): string {
  const o = input ?? {};
  // Antigravity names its arguments its own way (CommandLine, Path).
  const detail = ['command', 'file_path', 'path', 'url', 'pattern', 'CommandLine', 'Path', 'AbsolutePath', 'Url'].map((k) => o[k]).find((v) => typeof v === 'string' && v.trim());
  const text = typeof detail === 'string' ? detail.replace(/\s+/g, ' ').trim() : '';
  return text ? `${toolName}: ${text.length > 160 ? `${text.slice(0, 159)}…` : text}` : toolName;
}

/**
 * The model a chat runs. A chat with none chosen ("default") runs the newest
 * Opus, not whatever Claude recommends: the recommendation is Anthropic's to
 * change, and the owner wants Opus unless a chat says otherwise. 'opus' is
 * Claude's alias for its newest Opus, so this moves on with new releases.
 */
export const DEFAULT_MODEL = 'opus';
export function modelToRun(chosen?: string | null): string {
  return chosen && chosen !== 'default' ? chosen : DEFAULT_MODEL;
}

/** How a session's query picks up its conversation: resumed, or for a new fork, branched off the original. */
export function resumeOptions(meta: Pick<SessionMeta, 'sdkSessionId' | 'forkPending'>): { resume?: string; forkSession?: boolean } {
  if (!meta.sdkSessionId) return {};
  return meta.forkPending ? { resume: meta.sdkSessionId, forkSession: true } : { resume: meta.sdkSessionId };
}

export interface SessionCallbacks {
  /** Starts an engine so that it outlives this daemon (engines.ts); without it, engines are children of this process. */
  startEngine?(what: Omit<EngineStart, 'id'>, opts?: EngineProcessOptions): EngineProcess;
  /** Takes up an engine an earlier daemon left running. */
  joinEngine?(ref: EngineRef, opts?: EngineProcessOptions): EngineProcess;
  /** Something is under way for this chat that only this process can finish, such as a call to the owner's Mac. */
  busyElsewhere?(sessionId: string): boolean;
  onEvent(sessionId: string, event: PersistedEvent): void;
  /** Each API call's token usage, subagents' too, as it arrives: for the token-flow meter. */
  onTokens?(sessionId: string, usage: Record<string, unknown>, messageId?: string): void;
  onDelta(sessionId: string, text: string): void;
  /** Thinking as it streams. Optional: tests and old callers need not care. */
  onThinkingDelta?(sessionId: string, text: string): void;
  /**
   * Launch options that give this chat's main agent its task board; undefined
   * when the board could not be loaded, and the chat then runs without one.
   */
  boardOptions?(sessionId: string): Pick<Options, 'mcpServers' | 'hooks'> | undefined;
  /** Loopback HTTP MCP URL for this session's task board, when the gateway is listening. */
  boardMcpUrl?(sessionId: string): string | undefined;
  /** Loopback HTTP MCP URL by which this chat uses the owner's Mac. */
  macMcpUrl?(sessionId: string): string | undefined;
  /** What is running in the chat may have changed (see `activity`). */
  onActivity?(sessionId: string): void;
  onMetaChanged(): void;
  /** A session renamed itself; persist it and tell the windows. */
  onRetitled(): void;
  /**
   * What the other tabs on this project are called.
   *
   * A namer that cannot see its siblings names each session in isolation, and
   * produces "Receipt backend" beside "Backend typecheck": two fair names that
   * together tell you nothing about which tab to click.
   */
  siblingTitles(sessionId: string, cwd: string): string[];
  /** Raw ModelInfo[] from the SDK init handshake. */
  onModels(models: unknown[]): void;
  /**
   * Raw SDKRateLimitInfo from a live `rate_limit_event` message. Account-wide,
   * not scoped to this session — see the comment on the 'rate_limit_event'
   * case in handleSdkMessage for why this is the only wired source.
   */
  onRateLimit(info: Record<string, unknown>, sessionId?: string): void;
  /** Raw SDKControlGetUsageResponse from the experimental usage control call. */
  onUsage(usage: Record<string, unknown>): void;
  /** Current plan windows, for scheduling a retry off the real reset instant. */
  rateLimitWindows(sessionId?: string): RateLimits;
  /** Lifecycle logging (parked/retrying), so a stuck turn is diagnosable. */
  log(message: string): void;
  /**
   * The active account was refused at `ownResetAt`. The daemon records it and
   * may move to an account with room; the reply says when to retry and which
   * account we ended up on.
   */
  onLimited(ownResetAt: number, sessionId?: string): { retryAt: number; switchedTo: string | null; why: string };
  /** A login that has stopped working: mark it and move on if there is anywhere to go. */
  onAuthFailure(sessionId?: string): { retryAt: number; switchedTo: string | null };
  /** The config dir this chat runs on: null for the default ~/.claude. Absent: the default account. */
  accountFor?(sessionId: string): string | null;
  /**
   * Open incidents on the status page, or null when that could not be found out.
   * A callback rather than a direct import so a test can answer for the page,
   * and so nothing in a test run ever reaches the network.
   */
  fetchOpenIncidents(): Promise<StatusIncident[] | null>;
  /** About to fire a queued retry; may switch to an account whose limit ended. */
  beforeRetry(sessionId?: string): string | null;
  /** The set of subagents working for this session changed. */
  onAgents(sessionId: string, agents: Array<{ id: string; description: string }>): void;
  /** How to start Antigravity's ACP server (`agy acp`); null when it is not installed. */
  geminiCommand?(sessionId?: string): AcpCommand | null;
  /** Where Antigravity keeps its MCP servers, for /mcp in a Gemini chat. */
  geminiMcpConfig?(sessionId: string): string;
  /** Antigravity is installed and signed in: a Claude chat out of quota may offer to continue there. */
  geminiAvailable?(): boolean;
  /** The Gemini models an Antigravity session listed. */
  onGeminiModels?(models: EngineModel[]): void;
  /** The last known Gemini models, to drop an effort level a newly chosen model does not support. */
  geminiModels?(): EngineModel[];
  /**
   * When Gemini's used-up quota comes back (epoch ms), as Antigravity last
   * reported it for [model]'s quota group; null when it does not say.
   */
  geminiQuotaBack?(model?: string, sessionId?: string): number | null;
  /**
   * This session's Gemini account hit quota at `ownResetAt`. Record it and
   * rotate to another Gemini account with room if enabled and one exists.
   */
  onGeminiLimited?(ownResetAt: number, sessionId: string, model?: string): { retryAt: number; switchedTo: string | null; why: string };
  /** A Gemini login stopped working: mark it unusable and move on if another account works. */
  onGeminiAuthFailure?(sessionId: string, model?: string): { retryAt: number; switchedTo: string | null };
  /** About to fire a queued Gemini retry; may switch to a Gemini account with room. */
  beforeGeminiRetry?(sessionId: string, model?: string): string | null;
  /** A Gemini turn completed; refresh that account's usage in background if due. */
  onGeminiTurnFinished?(sessionId: string): void;
  /**
   * The Claude account a chat on another engine is named with: the chat's own
   * account when it has room, else another that has (null: the default
   * account); undefined when no Claude account has room.
   */
  titleConfigDir?(sessionId: string): string | null | undefined;
  /** Some Claude account has room now: a Gemini chat out of quota may offer to go back. */
  claudeHasRoom?(): boolean;
  /** How to start Codex's app-server (`codex app-server`) under this chat's Codex account; null when Codex is not installed. */
  codexCommand?(sessionId?: string): CodexCommand | null;
  /** Install Codex if it is missing; resolves once `codexCommand` can answer. Awaited before an app-server starts. */
  ensureCodex?(): Promise<void>;
  /**
   * Claude's user-scope MCP servers as Codex config (`mcp_servers`), for
   * this chat's Codex threads; the chat's task board is added to them here.
   */
  codexMcpServers?(sessionId: string): Record<string, unknown>;
  /** Codex is installed and signed in: a Claude chat out of quota may offer to continue there. */
  codexAvailable?(): boolean;
  /** The Codex models `model/list` gave. */
  onCodexModels?(models: EngineModel[]): void;
  /** The last known Codex models, to drop an effort a newly chosen model does not support. */
  codexModels?(): EngineModel[];
  /** Codex pushed `account/rateLimits/updated` for this chat's account: the raw RateLimitSnapshot. */
  onCodexRateLimits?(sessionId: string, rateLimits: unknown): void;
  /** When this chat's used-up Codex limit comes back (epoch ms), as last read; null when unknown. */
  codexQuotaBack?(sessionId?: string): number | null;
  /**
   * This chat's Codex account is used up until `ownResetAt`. Record it and
   * rotate to another Codex account with room if enabled and one exists.
   */
  onCodexLimited?(ownResetAt: number, sessionId: string): { retryAt: number; switchedTo: string | null; why: string };
  /** A Codex login stopped working: mark it unusable and move on if another account works. */
  onCodexAuthFailure?(sessionId: string): { retryAt: number; switchedTo: string | null };
  /** About to fire a queued Codex retry; may switch to a Codex account with room. */
  beforeCodexRetry?(sessionId: string): string | null;
  /** A Codex turn completed; refresh that account's usage in background if due. */
  onCodexTurnFinished?(sessionId: string): void;
}

/** What starts each engine, as the person would know it. */
const LAUNCHER_NAMES: Record<Engine, string> = { claude: 'Claude Code', gemini: 'Antigravity (agy)', codex: 'Codex' };

/** Antigravity refused a turn because the quota is used up. */
export function isGeminiQuota(message: string): boolean {
  return /quota|exhaust|rate.?limit|429|too many requests|limit (reached|exceeded)|capacity/i.test(message);
}

/** Antigravity refused a turn because the Google login is missing or expired. */
export function isGeminiAuthError(message: string): boolean {
  // Narrow on purpose: a match moves the chat to another Google account, and a
  // tool or MCP server failing to "log in" somewhere is not Antigravity's login.
  return /authentication required|unauthenticated|\bnot (?:signed|logged) in\b|please (?:sign|log) ?in|invalid_grant|token (?:has )?expired/i.test(
    message,
  );
}

/** "resets in 2h 13m", "reset after 45m", "retry in 30s": the wait Antigravity names, in ms. */
export function geminiWaitFrom(message: string): number | null {
  const m = /(?:reset|retry|try again|available)[^0-9]{0,24}((?:\d+\s*[hms][a-z]*\s*)+)/i.exec(message);
  if (!m) return null;
  let ms = 0;
  for (const [, n, unit] of m[1].matchAll(/(\d+)\s*([hms])/gi)) {
    ms += Number(n) * (unit.toLowerCase() === 'h' ? 3_600_000 : unit.toLowerCase() === 'm' ? 60_000 : 1000);
  }
  return ms > 0 ? ms : null;
}

/** With nothing better to go on: 15 minutes, then longer, at most an hour. */
const GEMINI_QUOTA_FALLBACK_MS = 15 * 60_000;
const GEMINI_QUOTA_MAX_WAIT_MS = 60 * 60_000;


/** "Rate limit reached ..." notices that may offer Gemini: a real limit with nowhere left on Claude. */
function offersGemini(why: string): boolean {
  return why !== 'switched' && why !== 'cooldown' && why !== 'stalled' && why !== 'overloaded' && why !== 'launch-failed';
}

/** Antigravity refused because it has no Google login (ACP's auth_required, or agy's own words). */
export function isGeminiSignIn(message: string): boolean {
  return /sign ?in|log ?in|logged in|unauthenticated|authenticat|auth_required|credentials/i.test(message);
}

/** Google's servers, not this chat or its quota: worth asking again shortly. */
export function isGeminiOverload(message: string): boolean {
  return /overloaded|\b503\b|\bUNAVAILABLE\b|high demand|server is busy|temporarily unavailable/i.test(message);
}

/** What Antigravity's failure means for the person reading the chat. */
export function geminiErrorText(message: string): string {
  if (isGeminiSignIn(message)) {
    return `Antigravity is not signed in on this server. Sign in to Google from the model menu, then send the message again. (${message})`;
  }
  if (/quota|exhaust|rate.?limit|429/i.test(message)) {
    return `Gemini's quota is used up for now. (${message})`;
  }
  return `Gemini failed: ${message}`;
}

/** A turn the plan limit rejected, held until the window resets. */
interface PendingTurn {
  retryAt: number;
  attempts: number;
  /** The limit notice itself, for the panel message and for parsing the reset. */
  text: string;
}

/** "30 minutes", "12 hours" — a span in the unit that reads as a decision. */
function humanSpan(ms: number): string {
  const mins = Math.round(ms / 60_000);
  if (mins < 60 || mins % 60 !== 0) return `${mins} minutes`;
  const hours = mins / 60;
  return `${hours} ${hours === 1 ? 'hour' : 'hours'}`;
}

/**
 * What the panel says about a limit.
 *
 * Every non-switch outcome used to read "Rate limit reached on every account",
 * including the cooldown — so a retry seconds after a switch claimed all four
 * accounts were spent when nothing of the sort had been established. Say what
 * actually happened instead.
 */
function limitNotice(
  decision: { switchedTo: string | null; why: string },
  when: string,
  engine: Engine = 'claude',
): string {
  const sent = `"${RESUME_MESSAGE}" will be sent automatically at ${when} — you don't need to come back.`;
  switch (decision.why) {
    case 'stalled':
      return `This turn stopped responding. ${sent}`;
    case 'overloaded': {
      // Named as somebody else's problem on purpose: the first instinct on
      // seeing a turn fail and requeue is to go and look at your own quota.
      //
      // An interval, not an instant. A limit resets at a time worth knowing and
      // planning around; an overload just needs asking again, and an absolute
      // ISO timestamp -- which is what `when` is -- reads as precision about
      // something nobody can predict.
      const mins = Math.round(OVERLOAD_RETRY_MS / 60_000);
      return (
        `${ENGINE_NAMES[engine]}'s servers are overloaded. Nothing is wrong with this session or your quota. ` +
        `"${RESUME_MESSAGE}" will be sent again in ${mins} minutes, and every ${mins} ` +
        `minutes after that until it goes through — you don't need to come back.`
      );
    }
    case 'launch-failed': {
      // Not the SDK's explanation. It blames a libc mismatch -- a musl binary
      // on a glibc host -- on any spawn failure where the file exists, without
      // ever reading the errno. That arrived on a glibc host bundling only the
      // glibc build, where the same binary ran three times in a row a minute
      // later, and sent someone hunting a dynamic loader they do not need.
      const secs = Math.round(LAUNCH_RETRY_MS / 1000);
      return (
        `${LAUNCHER_NAMES[engine]} could not be started for this turn. Nothing was sent, so nothing is half-done. ` +
        `This is usually momentary rather than a broken install -- retrying in ${secs} seconds, ` +
        `up to ${MAX_LAUNCH_ATTEMPTS} times.`
      );
    }
    case 'switched':
      return `Rate limit reached. Switched to account "${decision.switchedTo}" and continuing — you don't need to come back.`;
    case 'cooldown':
      return `Rate limit reached. Another session just switched accounts, so retrying on that one — ${sent}`;
    case 'cooldown-limited':
      return `Rate limit reached on this account too. Waiting for the account switch to settle, then trying another — ${sent}`;
    case 'all-limited':
      return `Rate limit reached on every account. ${sent}`;
    default:
      // disabled / single-account: nothing is known about other accounts.
      return `Rate limit reached. ${sent}`;
  }
}

/** Truncate long tool payloads before persisting/rendering. */
function summarize(value: unknown, max = 2000): string {
  let text: string;
  if (typeof value === 'string') text = value;
  else {
    try {
      text = JSON.stringify(value);
    } catch {
      text = String(value);
    }
  }
  return text.length > max ? `${text.slice(0, max)}\n… [truncated]` : text;
}

/** How long a Claude Code started for /mcp is given to finish connecting before the list is answered. */
const MCP_SETTLE_MS = 6_000;

/** What a chat has to know, besides what is on disk, to go on in another process. */
const KEPT = [
  'status', 'agents', 'boardCalls', 'hasLevelSignal', 'lastSdkActivityAt', 'lastTurnActivityAt', 'lastCallUsage', 'agentNames',
  'mainTool', 'turnAt', 'consecutiveRetries', 'engineTitle', 'lostContext',
] as const;

/**
 * A tool call Claude made of a daemon that ended before it answered. The board
 * takes the same update twice; the owner's Mac must not run a command twice.
 */
export function askedAgain(line: Record<string, unknown>): Record<string, unknown> | undefined {
  const request = line.request as { subtype?: string; server_name?: string; message?: { id?: unknown; method?: string } } | undefined;
  if (request?.subtype !== 'mcp_message' || request.server_name !== MAC_SERVER || request.message?.method !== 'tools/call') return undefined;
  const text = 'The server stopped while this was asked of the Mac. Whether it was done is unknown: check before doing it again.';
  const mcp_response = { jsonrpc: '2.0', id: request.message.id, result: { content: [{ type: 'text', text }], isError: true } };
  return { type: 'control_response', response: { subtype: 'success', request_id: line.request_id, response: { mcp_response } } };
}

/** Whether a question is the same one: what it asks. */
const cardKey = (what: string, input: unknown): string => `${what} ${JSON.stringify(input)}`;

export class DaemonSession {
  readonly meta: SessionMeta;
  status: SessionStatus = 'idle';
  /** Where the binary is actually started; see workingDirectory(). */
  private effectiveCwd = '';
  /** Checked once per session, not per turn: a stat on every send is waste. */
  private cwdChecked = false;
  /** Polls the status page while a turn is parked on an overload. */
  private statusTimer: NodeJS.Timeout | null = null;
  /** The incident already named in the panel, so it is said once, not every minute. */
  private namedIncident: string | null = null;
  /** Set while a turn is parked waiting for a rate limit to reset. */
  private pending: PendingTurn | null = null;
  private retryTimer: NodeJS.Timeout | null = null;
  /**
   * Retries since the last turn that actually completed.
   *
   * Not read from `pending`, which runPendingRetry clears before sending — so
   * the next park computed attempts as 1 every time and MAX_ATTEMPTS was
   * unreachable. A stalled session looped on that for hours: six "retry #1"
   * parks, 22 minutes apart, with nothing to stop it.
   */
  private consecutiveRetries = 0;
  /** Subagents dispatched this turn, and when each last produced anything. */
  private agents = new Map<string, AgentActivity>();
  /** The subagents at work now, with their progress, for the task board. */
  readonly liveAgents = new LiveAgents((id) =>
    originalCall(transcriptFiles(this.meta.sdkSessionId, accountsStore.allConcreteDirs()), id),
  );
  /** Board calls under way, whose results are kept out of the chat as the calls were. */
  private readonly boardCalls = new Set<string>();
  /**
   * Set once the CLI reports its live task set. From then on that is the only
   * source: it is exact and carries the ids stopTask needs, whereas inferring
   * from message activity is a heuristic with no handle to stop anything.
   */
  private hasLevelSignal = false;
  private agentTimer: NodeJS.Timeout | null = null;
  private lastAgentSignature: string | null = '';
  /** Last time the SDK said anything at all: background work still reporting keeps the chat `busy`. */
  private lastSdkActivityAt = 0;
  /**
   * Last sign of life from the turn under way, on either engine, for the stall
   * watchdog. Apart from lastSdkActivityAt on purpose: Gemini's chatter ends
   * with its turn, and counting it as background work refused a move for 45
   * seconds after every answer.
   */
  private lastTurnActivityAt = 0;
  private stallTimer: NodeJS.Timeout | null = null;
  /** Newest events, oldest first, capped at MAX_TAIL — never the full transcript. */
  private tail: PersistedEvent[] = [];
  /** Total valid events ever appended (this session's next seq number). */
  private totalCount = 0;
  /** Valid events written to the *active* log file since it was last rotated. */
  private activeCount = 0;
  private input: InputQueue<unknown> | null = null;
  private activeQuery: ReturnType<typeof query> | null = null;
  private pendingPermissions = new Map<
    string,
    {
      isQuestion: boolean;
      /** A form an engine is waiting on: answered no when its turn stops, as a permission is. */
      cancellable?: boolean;
      /** Asked by the server itself, which can ask again wherever the chat is open: holds up no move. */
      movable?: boolean;
      /** What an engine asked, for knowing it when it is asked again. */
      key?: string;
      settle: (allow: boolean, message?: string, answers?: Record<string, string>) => void;
    }
  >();
  private callbacks: SessionCallbacks;
  /** Cards in the chat from before this process took it up, whose question the engine asks again: request ids by key. */
  private readonly asked = new Map<string, string[]>();
  /** Answers given to those before the engine asked again. */
  private readonly early = new Map<string, [boolean, string | undefined, Record<string, string> | undefined]>();
  /** Claude Code's process, when it can outlive this daemon. */
  private claudeProcess: EngineProcess | null = null;
  /** Messages handed to the Agent SDK for this process. */
  private messagesIn = 0;
  /** The engine was started by an earlier version of the daemon. */
  private adopted = false;
  /**
   * A raw fd written synchronously, not a WriteStream: opening a stream is
   * asynchronous, so a rotation check running right after a write could
   * otherwise race the file's very creation. A sync fd makes "written" and
   * "exists on disk" the same moment, so rotateIfNeeded can never observe a
   * partially-open file. Volume here is interactive chat events, not a hot
   * loop, so the blocking write is not a concern.
   */
  private logFd: number | null = null;
  /** Usage of the most recent assistant API call — the true context size. */
  private lastCallUsage: Record<string, unknown> | null = null;
  /** Runs this chat's turns while it is on Gemini; created on its first message there. */
  private gemini: GeminiRunner | null = null;
  /** Runs this chat's turns while it is on Codex; created on its first message there. */
  /** The Codex app-server being let go, until it has exited. */
  private codexStopping: Promise<void> | null = null;
  private codex: CodexRunner | null = null;
  /** Engines whose own conversation was lost: their next message is told the recent chat. */
  private readonly lostContext = new Set<Engine>();

  constructor(meta: SessionMeta, callbacks: SessionCallbacks) {
    this.meta = meta;
    this.callbacks = callbacks;
    const { tail, count, perFile } = loadTailAndCount(allLogFiles(meta.id), MAX_TAIL);
    this.tail = tail;
    this.totalCount = count;
    this.activeCount = perFile[perFile.length - 1] ?? 0;
    // What each agent was last asked to do, which only the messages say: a
    // server restart would otherwise leave resumed agents on no task.
    for (const { event } of tail) {
      if (event.type === 'tool_use' && event.toolName === 'SendMessage') this.liveAgents.order(event.input);
    }
    // Catch up a pre-existing oversized active file (e.g. one that predates
    // this rotation policy) immediately, rather than waiting for its next
    // appended event.
    this.rotateIfNeeded();
  }

  get eventCount(): number {
    return this.totalCount;
  }

  /**
   * Events at or after `seq`, keeping only the newest `limit` (mirrors what
   * callers used to do themselves after fetching everything — pushed down
   * here so a request bounded to `limit` never has to materialize more).
   * `hasEarlier` tells the caller whether older events were cut off.
   */
  /** The newest `limit` events before `beforeSeq`, for scrolling back through a chat. */
  eventsBefore(beforeSeq: number, limit: number): { events: PersistedEvent[]; hasEarlier: boolean } {
    const end = Math.min(Math.max(0, beforeSeq), this.totalCount);
    const start = Math.max(0, end - Math.max(1, limit));
    if (end <= start) return { events: [], hasEarlier: false };
    const tailStart = this.totalCount - this.tail.length;
    const events =
      start >= tailStart
        ? this.tail.slice(start - tailStart, end - tailStart)
        : readRange(allLogFiles(this.meta.id), start, end);
    return { events, hasEarlier: start > 0 };
  }

  eventsSince(seq: number, limit: number): { events: PersistedEvent[]; hasEarlier: boolean } {
    const start = Math.max(0, seq);
    const total = this.totalCount;
    if (start >= total) return { events: [], hasEarlier: false };
    const effectiveStart = Math.max(start, total - limit);
    const hasEarlier = effectiveStart > start;
    const tailStart = total - this.tail.length;
    const events =
      effectiveStart >= tailStart
        ? this.tail.slice(effectiveStart - tailStart)
        : readRange(allLogFiles(this.meta.id), effectiveStart, total);
    return { events, hasEarlier };
  }

  /**
   * Move the active log file to a new archive generation once it has grown
   * past ROTATE_THRESHOLD events, so no single file this daemon ever reads or
   * writes can grow without bound. Nothing is deleted — the archive stays on
   * disk and stays readable via allLogFiles(); only the *active* file (the one
   * new events are appended to) resets to empty.
   */
  private rotateIfNeeded(): void {
    if (this.activeCount < ROTATE_THRESHOLD) return;
    this.clearToolTracking();
    if (this.logFd !== null) {
      fs.closeSync(this.logFd);
      this.logFd = null;
    }
    if (rotateActiveLog(this.meta.id)) this.activeCount = 0;
  }

  private appendEvent(event: ChatEvent): void {
    // Counted here rather than where the message is sent, because this is the
    // one place every appended event passes through. Past twenty images the API
    // tightens the per-image limit for the whole request, so the panel needs to
    // know how close this conversation is before it shrinks the next upload --
    // and the number cannot be recovered later: the log rotates and the tail is
    // capped.
    if (event.type === 'user_message') {
      const images = (event.attachments ?? []).filter((a) => a.kind === 'image').length;
      if (images > 0) {
        this.meta.imageCount = (this.meta.imageCount ?? 0) + images;
        this.callbacks.onMetaChanged();
      }
      // `/clear` and `/new` start a different conversation in the same tab, so
      // the name is owed again at the next completed turn rather than at the
      // next five-minute mark -- and it is owed from here, since nothing above
      // this line is part of the conversation any more.
      //
      // Here rather than in sendMessage(): this is the one place a message from
      // the person is recorded, so no other way of sending one can miss it.
      if (typeof event.text === 'string' && clearsHistory(event.text)) {
        this.meta.clearedAt = this.totalCount;
        delete this.meta.titledAt;
        // The old conversation's names say nothing about this one: keeping them
        // would stop the new subject from ever taking a name the old one had.
        delete this.meta.pastTitles;
        delete this.meta.pendingTitle;
        this.callbacks.onMetaChanged();
      }
    }
    const persisted: PersistedEvent = { seq: this.totalCount, ts: Date.now(), event };
    this.totalCount++;
    this.tail.push(persisted);
    if (this.tail.length > MAX_TAIL) this.tail.shift();
    if (this.sdkParent && 'agent' in event && event.agent) {
      const call = this.sdkParent;
      const list = this.agentEvents.get(call) ?? [];
      this.agentEvents.delete(call); // the most recent last, so the oldest go first
      list.push(persisted);
      if (list.length > MAX_AGENT_EVENTS) list.shift();
      this.agentEvents.set(call, list);
      for (const oldest of this.agentEvents.keys()) {
        if (this.agentEvents.size <= MAX_AGENT_LOGS) break;
        this.agentEvents.delete(oldest);
      }
    }
    if (this.logFd === null) {
      this.logFd = fs.openSync(sessionLogPath(this.meta.id), 'a');
    }
    fs.writeSync(this.logFd, `${JSON.stringify(persisted)}\n`);
    this.activeCount++;
    this.callbacks.onEvent(this.meta.id, persisted);
    this.rotateIfNeeded();
    this.engineProcess?.changed();
  }

  // ---------- going on in another process ----------------------------------

  /** The running engine, when it can outlive this daemon. */
  private get engineProcess(): EngineProcess | null {
    return this.claudeProcess ?? this.codex?.kept ?? this.gemini?.kept ?? null;
  }

  /** The engine this chat runs on, by its id with the keeper. */
  get engineId(): string | null {
    return this.engineProcess?.ref.id ?? null;
  }

  /** This chat as it stands, for a daemon that takes up its engine; null while only this one can go on with it. */
  private freeze(): Record<string, unknown> | null {
    if (this.pending) return null;
    const runner = this.claudeProcess ? {} : (this.codex?.freeze() ?? this.gemini?.freeze() ?? null);
    if (!runner) return null;
    const cards = [...this.pendingPermissions].flatMap(([requestId, p]) => (p.key ? [{ key: p.key, requestId }] : []));
    // Asked before this process, and not asked again yet.
    for (const [key, ids] of this.asked) for (const requestId of ids) cards.push({ key, requestId });
    return { v: ENGINE_STATE, ...fieldsOf(this, KEPT), live: this.liveAgents.freeze(), cards, runner };
  }

  /**
   * Can this chat go on in another daemon right now, turn and all? Not while
   * the server itself is in the middle of something for it: a message not yet
   * passed on, a question an engine did not ask, a call to the owner's Mac.
   */
  get portable(): boolean {
    if (!this.engineProcess || this.callbacks.busyElsewhere?.(this.meta.id)) return false;
    if (this.claudeProcess && this.claudeProcess.messagesIn !== this.messagesIn) return false;
    if ([...this.pendingPermissions.values()].some((p) => !p.movable && !p.key)) return false;
    return this.freeze() !== null;
  }

  /** Lets go of the running engine and closes the chat here. What the next daemon needs, or null when the engine was lost. */
  async leave(): Promise<EngineRef | null> {
    const process = this.engineProcess;
    if (!process) return null;
    const left = process.leave();
    const active = this.activeQuery;
    this.activeQuery = null;
    this.claudeProcess = null;
    this.codex?.letGo();
    this.codex = null;
    this.gemini?.letGo();
    this.gemini = null;
    const ref = await left;
    try {
      active?.close(); // only the SDK's own end of it now
    } catch {
      // closed already
    }
    await this.dispose();
    return ref;
  }

  /** Goes on with an engine an earlier daemon left running. False when what was left cannot be read. */
  join(ref: EngineRef): boolean {
    const from = ref.state as Record<string, unknown> | null;
    if (!this.callbacks.joinEngine || !from || from.v !== ENGINE_STATE || from.runner === undefined || ref.engine !== this.engine) return false;
    if (this.engineProcess || this.pending) return false;
    setFields(this, KEPT, from);
    this.liveAgents.thaw(from.live as Record<string, unknown>);
    for (const { key, requestId } of from.cards as Array<{ key: string; requestId: string }>) this.asked.set(key, [...(this.asked.get(key) ?? []), requestId]);
    this.adopted = true;
    const runner = from.runner as Record<string, unknown>;
    if (this.engine === 'claude') this.ensureQuery(ref);
    else {
      const process = this.callbacks.joinEngine(ref);
      process.snapshot = () => this.freeze();
      if (this.engine === 'codex') {
        this.codex = this.newCodex();
        this.codex.thaw(runner, process);
      } else {
        this.gemini = new GeminiRunner(this.geminiHost(), this.callbacks.geminiCommand?.(this.meta.id) ?? { cmd: '', args: [] });
        this.gemini.thaw(runner, process);
      }
    }
    if (this.status === 'running') this.armStallWatchdog();
    this.publishAgents();
    this.callbacks.onActivity?.(this.meta.id);
    return true;
  }

  /** An engine from before an update ends once its chat is quiet: the next message starts the new version's. */
  renew(): void {
    if (!this.adopted || !this.movable) return;
    this.adopted = false;
    this.callbacks.log(`session ${this.meta.id} is quiet: its next message starts the new version's ${LAUNCHER_NAMES[this.engine]}`);
    this.disposeActiveQuery();
    this.disposeGemini();
    this.disposeCodex();
  }

  /** The card an engine's question is on: a new one, or the one already in the chat when it is asked again. */
  private raise(key: string, event: (requestId: string) => ChatEvent, settle: { isQuestion: boolean; cancellable?: boolean; settle: (allow: boolean, message?: string, answers?: Record<string, string>) => void }): string {
    const before = this.asked.get(key);
    const requestId = before?.shift() ?? randomUUID();
    if (before && before.length === 0) this.asked.delete(key);
    this.pendingPermissions.set(requestId, { ...settle, key });
    if (!before) this.appendEvent(event(requestId));
    else this.engineProcess?.changed();
    const answer = this.early.get(requestId);
    // Once the caller has the card's id.
    if (answer && this.early.delete(requestId)) queueMicrotask(() => this.resolvePermission(requestId, ...answer));
    return requestId;
  }

  /** A turn ended: what was asked before this process took it up, and never again, is moot. */
  private dropAsked(): void {
    const left = [...this.asked.values()].flat();
    this.asked.clear();
    this.early.clear();
    for (const requestId of left) this.appendEvent({ type: 'permission_resolved', requestId, allowed: false });
  }

  private setStatus(status: SessionStatus, detail?: string): void {
    if (this.status === status) return;
    this.status = status;
    this.turnAt = Date.now();
    this.mainTool = undefined;
    this.appendEvent({ type: 'status', status, detail });
  }

  /**
   * Is a message with this client id already in the transcript?
   *
   * Searched in the in-memory tail -- the newest thousand events -- which is
   * where a retry lands: it follows the original by seconds or minutes, never
   * by a thousand events.
   */
  hasClientMessage(clientMessageId: string): boolean {
    return this.tail.some(
      (p) => p.event.type === 'user_message' && p.event.clientMessageId === clientMessageId,
    );
  }

  /** False, and nothing sent, when this is a retry of a message already here. */
  sendMessage(text: string, attachments: Attachment[] = [], clientMessageId?: string): boolean {
    if (clientMessageId && this.hasClientMessage(clientMessageId)) return false;
    // Keep the path and media type so the panel can render a thumbnail on
    // replay; the base64 itself is deliberately never persisted.
    const labels: AttachmentRef[] = attachments.map((a) =>
      a.kind === 'image'
        ? {
            kind: 'image',
            label: a.name,
            ...(a.path ? { path: a.path } : {}),
            mediaType: a.mediaType,
          }
        : { kind: 'file', label: a.path, path: a.path },
    );
    const seq = this.totalCount;
    this.appendEvent({
      type: 'user_message',
      text,
      ...(labels.length ? { attachments: labels } : {}),
      ...(clientMessageId ? { clientMessageId } : {}),
    });

    const filePaths = attachments.filter((a) => a.kind === 'file') as Array<{ path: string }>;
    const fullText = filePaths.length
      ? `${text}\n\nAttached files (read them as needed):\n${filePaths.map((a) => a.path).join('\n')}`
      : text;

    // Answered here, never sent: Claude Code's own answer is one line that
    // points at a terminal the phone does not have. An app that knows /mcp
    // opens its panel instead and never sends it; this is for one that doesn't.
    if (isMcpCommand(text)) {
      void this.answerMcpCommand();
      return true;
    }

    // A new message supersedes anything parked: the user is driving now, and
    // silently sending an old turn first would be a surprise.
    if (this.pending) this.cancelPendingRetry('superseded by a new message');

    if (this.engine === 'gemini') {
      this.sendToGemini(fullText, attachments, seq);
      return true;
    }
    if (this.engine === 'codex') {
      this.sendToCodex(fullText, attachments, seq);
      return true;
    }

    // Nothing to send into: the session already said why, and pushing anyway
    // would leave it "running" forever against a query that never started.
    // Accepted either way: the message is in the transcript, and the session
    // has said why nothing ran -- resending it would only add a second copy.
    if (!this.ensureQuery()) return true;
    const content: unknown[] = [];
    for (const a of attachments) {
      if (a.kind === 'image') {
        content.push({
          type: 'image',
          source: { type: 'base64', media_type: a.mediaType, data: a.data },
        });
      }
    }
    // After ensureQuery: it is what finds out a conversation was lost.
    const handoff = this.takeHandoff('claude', seq);
    content.push({ type: 'text', text: `${handoff ?? ''}${fullText}` });
    const envelope = {
      type: 'user',
      message: { role: 'user', content },
      parent_tool_use_id: null,
      session_id: this.meta.sdkSessionId ?? '',
    };
    this.messagesIn++;
    this.input!.push(envelope);
    this.setStatus('running');
    this.armStallWatchdog();
    return true;
  }

  /**
   * The chat's live query, for its MCP controls. A Claude chat with none
   * starts Claude Code to ask -- nothing is sent to Claude, so it costs no
   * tokens -- and the query stays for the next message, as after any turn.
   */
  mcpControl(): { q: McpControl; started: boolean } {
    if (this.engine !== 'claude') {
      throw new Error(`This chat runs on ${ENGINE_NAMES[this.engine]}: ${this.engine === 'gemini' ? 'Antigravity' : 'Codex'} keeps its own MCP servers.`);
    }
    if (this.activeQuery) return { q: this.activeQuery as unknown as McpControl, started: false };
    if (!this.ensureQuery() || !this.activeQuery) {
      throw new Error('Claude Code could not be started for this chat, so its MCP servers cannot be listed. The chat says why.');
    }
    return { q: this.activeQuery as unknown as McpControl, started: true };
  }

  /** The /mcp panel for this chat, on whichever engine it runs. */
  async mcpPanel(): Promise<McpPanel> {
    if (this.engine === 'gemini') {
      const file = this.callbacks.geminiMcpConfig?.(this.meta.id) ?? path.join(os.homedir(), '.gemini', 'config', 'mcp_config.json');
      return geminiPanel(file);
    }
    if (this.engine === 'codex') return codexPanel(this.codexServers(), this.codex?.mcpStatus);
    const { q, started } = this.mcpControl();
    // A Claude Code started just now still reads every remote server as connecting.
    const rows = await listServers(q, started ? MCP_SETTLE_MS : 0);
    return panel('claude', rows, started ? 'Claude Code was not running for this chat, so it was started to ask. Nothing was sent to Claude.' : undefined);
  }

  /** `/mcp` from an app that sends it: said in the chat, as the terminal would, with where to manage them. */
  private async answerMcpCommand(): Promise<void> {
    try {
      const { servers } = await this.mcpPanel();
      const waiting = servers.filter((r) => r.status === 'needs-auth').map((r) => r.name);
      const detail =
        `MCP servers: ${summarizeMcp(servers)}.` +
        (waiting.length ? ` Waiting for sign-in: ${waiting.join(', ')}.` : '') +
        ' Update Claude Persist to see them and sign in from here with /mcp.';
      this.appendEvent({ type: 'status', status: this.status, detail });
    } catch (err) {
      this.appendEvent({ type: 'status', status: this.status, detail: `Could not list MCP servers: ${err instanceof Error ? err.message : String(err)}` });
    }
  }

  /** What runs this chat's turns. */
  get engine(): Engine {
    return this.meta.engine ?? 'claude';
  }

  /** The Gemini model Antigravity reports running, while it runs this chat. */
  get geminiActiveModel(): string | undefined {
    return this.gemini?.currentModel;
  }

  /** The Codex model the app-server reports running, while it runs this chat. */
  get codexActiveModel(): string | undefined {
    return this.codex?.currentModel;
  }

  /** The reasoning effort the app-server reports running, while it runs this chat. */
  get codexActiveEffort(): SessionMeta['codexEffort'] {
    return this.codex?.currentEffort as SessionMeta['codexEffort'];
  }

  /** Codex's usage windows for this chat's account, as the app-server last reported them. */
  get codexLimits(): CodexLimit[] {
    return this.codex?.lastLimits ?? [];
  }

  /** Record that `engine` has seen everything before `seq`. */
  private markSeen(engine: Engine, seq: number): void {
    if (this.meta.engineSeen?.[engine] === seq) return;
    this.meta.engineSeen = { ...this.meta.engineSeen, [engine]: seq };
    this.callbacks.onMetaChanged();
  }

  /**
   * The account of what `engine` missed, for the message at `seq`, or null.
   *
   * Due when the other engine ran here after this one last did (each engine's
   * mark is moved on as it runs, and the engine being left is marked when a
   * chat moves), or when this engine's own conversation was lost. Either way
   * the engine has now seen up to this message.
   */
  private takeHandoff(engine: Engine, seq: number): string | null {
    const seen = this.meta.engineSeen?.[engine];
    // The engine that ran here most recently of the others is the one to name.
    const other = this.latestOther(engine);
    const otherSeen = other ? this.meta.engineSeen?.[other] : undefined;
    const lost = this.lostContext.delete(engine);
    const due = lost || (otherSeen !== undefined && otherSeen > (seen ?? -1));
    this.markSeen(engine, seq + 1);
    if (!due) return null;
    // Never from before a /clear: that conversation is gone for both engines.
    const floor = Math.max(lost ? 0 : (seen ?? 0), this.meta.clearedAt ?? 0);
    // A long chat is read from its tail: the account keeps the newest anyway.
    const from = Math.max(floor, seq - 1500);
    if (from >= seq) return null;
    const tailStart = this.totalCount - this.tail.length;
    const events =
      from >= tailStart ? this.tail.slice(from - tailStart, seq - tailStart) : readRange(allLogFiles(this.meta.id), from, seq);
    return buildHandoff(events, engine, undefined, lost ? 'fresh' : 'switch', other);
  }

  /** Of the engines other than `engine`, the one that has seen the most of this chat; undefined when none has run. */
  private latestOther(engine: Engine): Engine | undefined {
    let best: Engine | undefined;
    for (const e of ['claude', 'gemini', 'codex'] as const) {
      if (e === engine) continue;
      const at = this.meta.engineSeen?.[e];
      if (at !== undefined && (best === undefined || at > (this.meta.engineSeen?.[best] ?? -1))) best = e;
    }
    return best;
  }

  /**
   * After a turn on `engine`: it has seen the chat up to here -- unless an
   * account of another engine's part is still owed (held back from a slash
   * command), which marking it seen now would drop.
   */
  private markTurnSeen(engine: Engine): void {
    const seen = this.meta.engineSeen ?? {};
    const other = this.latestOther(engine);
    if (!other || (seen[other] ?? -1) <= (seen[engine] ?? -1)) this.markSeen(engine, this.totalCount);
  }

  private sendToGemini(text: string, attachments: Attachment[], seq: number): void {
    if (clearsHistory(text)) {
      this.clearGemini();
      return;
    }
    if (!this.gemini) {
      const command = this.callbacks.geminiCommand?.(this.meta.id) ?? null;
      if (!command) {
        this.appendEvent({
          type: 'status',
          status: 'error',
          detail: 'Antigravity (agy) is not installed on this server, so this chat cannot run on Gemini. Install it, or move the chat back to Claude.',
        });
        this.setStatus('idle');
        return;
      }
      this.gemini = new GeminiRunner(this.geminiHost(), command);
    }
    this.gemini.send(() => {
      const blocks: AcpBlock[] = [];
      for (const a of attachments) if (a.kind === 'image') blocks.push({ type: 'image', mimeType: a.mediaType, data: a.data });
      // A slash command (/compact, /plan: agy lists its own) is read only from
      // the start of the prompt. What Gemini missed waits for the next message.
      const handoff = /^\/\S/.test(text.trim()) ? null : this.takeHandoff('gemini', seq);
      blocks.push({ type: 'text', text: `${handoff ?? ''}${text}` });
      return blocks;
    });
    this.setStatus('running');
    this.armStallWatchdog();
  }

  /**
   * `/clear` or `/new` on Gemini: agy has no such command, so the chat starts
   * a new Antigravity conversation itself. Nothing is sent: the next message
   * opens it.
   */
  private clearGemini(): void {
    if (this.gemini?.running) {
      this.appendEvent({
        type: 'status',
        status: this.status,
        detail: 'Gemini is still working. Stop it, or wait for it to finish, then clear the conversation.',
      });
      return;
    }
    void this.gemini?.stop();
    delete this.meta.geminiSessionId;
    delete this.meta.geminiForkPending;
    this.lostContext.delete('gemini');
    // Nothing before this is owed to Gemini any more.
    this.markSeen('gemini', this.totalCount);
    this.callbacks.onMetaChanged();
    this.callbacks.log(`session ${this.meta.id} cleared its Gemini conversation`);
    this.appendEvent({ type: 'status', status: this.status, detail: 'Started a new Gemini conversation. The next message begins it.' });
    if (this.status === 'running') this.setStatus('idle');
  }

  /** How a runner starts its engine so that it outlives this daemon. */
  private engineStarter(): Pick<GeminiHost, 'startEngine'> {
    const start = this.callbacks.startEngine;
    if (!start) return {};
    return {
      startEngine: ({ cmd, args }, cwd, env) => {
        const process = start({ session: this.meta.id, engine: this.engine, command: cmd, args, cwd, env });
        process.snapshot = () => this.freeze();
        this.adopted = false;
        return process;
      },
    };
  }

  /** The chat as the Gemini runner sees it. */
  private geminiHost(): GeminiHost {
    return {
      meta: this.meta,
      workingDirectory: () => this.workingDirectory(),
      boardMcpUrl: () => this.callbacks.boardMcpUrl?.(this.meta.id),
      macMcpUrl: () => this.callbacks.macMcpUrl?.(this.meta.id),
      append: (event) => this.appendGeminiEvent(event),
      delta: (text) => this.callbacks.onDelta(this.meta.id, text),
      thinkingDelta: (text) => this.callbacks.onThinkingDelta?.(this.meta.id, text),
      metaChanged: () => this.callbacks.onMetaChanged(),
      retitle: (title) => this.engineNamed(title, 'Antigravity'),
      askPermission: (toolName, input) => this.askToolPermission(toolName, input),
      cancelPermissions: () => {
        for (const [requestId, pending] of [...this.pendingPermissions.entries()]) {
          if (!pending.isQuestion) this.resolvePermission(requestId, false, 'Stopped.');
        }
      },
      ...this.engineStarter(),
      touch: () => {
        this.lastTurnActivityAt = Date.now();
      },
      tokens: (usage, id?: string) => this.callbacks.onTokens?.(this.meta.id, usage, id),
      toolActivity: (update) => this.handleGeminiToolActivity(update),
      toolsCleared: () => this.clearToolTracking(),
      contextLost: (previous, why) => {
        this.lostContext.add('gemini');
        this.appendEvent(
          why === 'fork'
            ? {
                type: 'status',
                status: this.status,
                detail: 'Antigravity could not branch the original Gemini conversation, so this fork starts a new Gemini session, told what happened in this chat.',
              }
            : {
                type: 'status',
                status: 'error',
                detail:
                  `Gemini's earlier conversation (session ${previous}) could not be reopened — continuing as a new ` +
                  'Gemini session, told what happened in this chat. The transcript above is preserved.',
              },
        );
      },
      turnEnded: (end) => {
        this.geminiTurnEnded(end);
        this.callbacks.onGeminiTurnFinished?.(this.meta.id);
      },
      turnFailed: (message, opts) => {
        this.callbacks.log(`session ${this.meta.id} Gemini turn failed: ${message}`);
        this.mainTool = undefined;
        // Out of quota is waited out and retried (or rotated), as a Claude limit is.
        if (isGeminiQuota(message)) {
          this.parkForGeminiQuota(message);
          return;
        }
        if (isGeminiAuthError(message) || isGeminiSignIn(message)) {
          const moved = this.callbacks.onGeminiAuthFailure?.(this.meta.id, this.gemini?.currentModel ?? (this.meta.geminiModel ? splitGeminiModelId(this.meta.geminiModel).model : undefined));
          if (moved?.switchedTo) {
            if (this.status === 'running') this.status = 'idle';
            this.appendEvent({
              type: 'status',
              status: 'error',
              detail:
                `The Google login for this Gemini account has expired. Switched to ` +
                `"${moved.switchedTo}" and continuing — you don't need to come back.`,
            });
            this.consecutiveRetries += 1;
            this.pending = { text: message, retryAt: moved.retryAt, attempts: this.consecutiveRetries };
            this.persistPending();
            this.scheduleRetry();
            return;
          }
          // No login is not momentary: asking again would fail the same way.
          this.setStatus('error', geminiErrorText(message));
          return;
        }
        // Google's servers busy, or agy would not start: asked again, as Claude's are.
        if (isGeminiOverload(message)) {
          this.status = 'error';
          this.parkForLimit(message, { overloaded: true });
        } else if (opts?.opening) {
          this.status = 'error';
          this.parkForLimit(message, { launchFailed: true });
        } else this.setStatus('error', geminiErrorText(message));
      },
      models: (models) => this.callbacks.onGeminiModels?.(models),
      log: (message) => this.callbacks.log(message),
    };
  }

  private appendGeminiEvent(event: ChatEvent): void {
    if (event.type === 'tool_use') {
      if (!isBoardToolName(event.toolName)) this.mainTool = event.toolName;
      if (isBoardToolName(event.toolName)) {
        if (event.toolUseId) this.boardCalls.add(event.toolUseId);
        return;
      }
    } else if (event.type === 'tool_result' && event.toolUseId && this.boardCalls.delete(event.toolUseId)) {
      return;
    }
    this.appendEvent(event);
  }

  /**
   * An event from a runner; `call` names the subagent's spawn call when a
   * subagent wrote it, so its events are kept under that call as a Claude
   * subagent's are (the phone opens an agent's own log from them).
   */
  private appendRunnerEvent(event: ChatEvent, call?: string): void {
    if (event.type === 'tool_use' && call && isBoardToolName(event.toolName)) {
      // A subagent's board calls stay off the chat, as the main agent's do; its last tool is not the main one.
      if (event.toolUseId) this.boardCalls.add(event.toolUseId);
      return;
    }
    if (!call) {
      this.appendGeminiEvent(event);
      return;
    }
    if (event.type === 'tool_result' && event.toolUseId && this.boardCalls.delete(event.toolUseId)) return;
    this.sdkParent = call;
    try {
      this.appendEvent(event);
    } finally {
      this.sdkParent = undefined;
    }
  }

  /** A runner's subagent took a step: the board counts it, and the chat is busy while it works. */
  private noteRunnerAgentStep(id: string, lastTool: string): void {
    const now = Date.now();
    this.lastSdkActivityAt = now;
    const agent = this.agents.get(id);
    if (agent) agent.lastActivityAt = now;
    if (this.liveAgents.stepExternal(id, lastTool)) this.callbacks.onActivity?.(this.meta.id);
  }

  private handleGeminiToolActivity(update: GeminiToolActivity): void {
    this.hasLevelSignal = true;
    let activityDirty = false;
    let agentsDirty = false;
    if (update.state === 'running') {
      const now = Date.now();
      for (const item of update.items) {
        const ref = taskRef(item.prompt) ?? taskRef(item.description);
        const label = describeWork(item.description, item.kind === 'command' ? 'Command' : 'Agent');
        const kind = item.kind === 'command' ? 'local_bash' : 'local_agent';
        const changed =
          item.kind === 'command'
            ? this.liveAgents.startExternalCommand(item.id, { description: item.description, ref, now })
            : this.liveAgents.startExternalAgent(item.id, { description: item.description, ref, now, ...(item.call ? { call: item.call } : {}) });
        if (changed) activityDirty = true;
        const existing = this.agents.get(item.id);
        if (!existing || existing.description !== label || existing.kind !== kind) {
          this.agents.set(item.id, { id: item.id, kind, description: label, lastActivityAt: now });
          agentsDirty = true;
        } else {
          existing.lastActivityAt = now;
        }
      }
    } else {
      for (const itemId of update.itemIds) {
        if (this.liveAgents.endExternal(itemId)) activityDirty = true;
        if (this.agents.delete(itemId)) agentsDirty = true;
      }
    }
    if (agentsDirty) this.publishAgents();
    if (activityDirty) this.callbacks.onActivity?.(this.meta.id);
  }

  private geminiTurnEnded(end: GeminiTurnEnd): void {
    this.runnerTurnEnded('gemini', end);
  }

  /** A turn on Gemini or Codex ended: its result, as a Claude turn's. */
  private runnerTurnEnded(
    engine: 'gemini' | 'codex',
    end: { stopReason: string; text: string; contextTokens?: number; contextWindow?: number; turnTokens?: number; durationMs?: number },
  ): void {
    this.mainTool = undefined;
    this.dropAsked();
    const summary = end.stopReason === 'cancelled' ? 'Stopped' : end.text.trim() || `Turn finished (${end.stopReason})`;
    this.appendEvent({
      type: 'result',
      summary: summarize(summary, 400),
      ...(end.durationMs !== undefined ? { durationMs: end.durationMs } : {}),
      ...(end.contextTokens ? { contextTokens: end.contextTokens } : {}),
      ...(end.contextWindow ? { contextWindow: end.contextWindow } : {}),
      ...(end.turnTokens ? { turnTokens: end.turnTokens } : {}),
    });
    this.meta.turns = (this.meta.turns ?? 0) + 1;
    this.markTurnSeen(engine);
    // Named by the same titler as a Claude chat, by the same rules.
    void this.maybeRetitle();
    this.consecutiveRetries = 0;
    this.callbacks.onActivity?.(this.meta.id);
    if (!(engine === 'gemini' ? this.gemini?.queued : this.codex?.queued)) this.setStatus('idle');
  }

  /** The name the engine itself last gave the conversation: used only where our titler cannot run. */
  private engineTitle: { name: string; by: string } | undefined;

  /**
   * Antigravity or Codex named the conversation. A chat is named by our titler
   * (as a Claude chat is) at the end of its turns, so this is kept as the
   * fallback, taken now only when the titler cannot run: no Claude account
   * with room to ask.
   */
  private engineNamed(name: string, by: string): void {
    this.engineTitle = { name, by };
    if (this.titleConfigDir() === undefined) this.takeEngineTitle(name, by, this.meta.titledAt === undefined);
  }

  /**
   * The Claude config dir the titler runs on: the chat's own account on
   * Claude; for a chat on another engine, a Claude account with room (the
   * chat's own first). Undefined when there is none.
   */
  private titleConfigDir(): string | undefined {
    if (this.engine === 'claude') return this.account ?? accountsStore.dirs.claudeDir;
    const dir = this.callbacks.titleConfigDir?.(this.meta.id);
    return dir === undefined ? undefined : (dir ?? accountsStore.dirs.claudeDir);
  }

  /** An engine's own name, taken like a generated one, never over one the person gave. */
  private takeEngineTitle(name: string, by: string, firstNaming: boolean): void {
    if (this.meta.titleSetByUser) return;
    const title = composeTitle(projectTag(this.meta.cwd), withoutTag(name));
    if (title === this.meta.title) return;
    if (!firstNaming) this.meta.pastTitles = rememberTitle(this.meta.pastTitles ?? [], this.meta.title);
    this.meta.titledAt = Date.now();
    this.meta.title = title;
    this.callbacks.log(`session ${this.meta.id} named itself "${title}" (${by})`);
    this.callbacks.onRetitled();
  }

  // ---------- Codex -------------------------------------------------------

  /** The MCP servers this chat's Codex threads get: Claude's user-scope servers, its task board and the owner's Mac. */
  private codexServers(): Record<string, unknown> {
    const board = this.callbacks.boardMcpUrl?.(this.meta.id);
    const mac = this.callbacks.macMcpUrl?.(this.meta.id);
    return {
      ...(this.callbacks.codexMcpServers?.(this.meta.id) ?? {}),
      ...(board ? { [BOARD_SERVER]: { url: board } } : {}),
      // A call answers within 45 s; copying a big file may take longer than Codex's own minute.
      ...(mac ? { [MAC_SERVER]: { url: mac, tool_timeout_sec: 120 } } : {}),
    };
  }

  /**
   * The runner, made on first use; false (and said in the chat) when Codex is
   * not installed and nothing here can install it. Where the server can, the
   * runner awaits the install before it starts the app-server.
   */
  private ensureCodex(): boolean {
    if (this.codex) return true;
    const canInstall = typeof this.callbacks.ensureCodex === 'function';
    if (!canInstall && !this.callbacks.codexCommand?.(this.meta.id)) {
      this.appendEvent({
        type: 'status',
        status: 'error',
        detail: 'Codex is not installed on this server, so this chat cannot run on Codex. Install it from the model menu, or move the chat back to Claude.',
      });
      this.setStatus('idle');
      return false;
    }
    this.codex = this.newCodex();
    return true;
  }

  private newCodex(): CodexRunner {
    return new CodexRunner(
      this.codexHost(),
      () => this.callbacks.codexCommand?.(this.meta.id) ?? null,
      async () => {
        // The app-server being let go (another account's) still holds the thread's writer lock until it is gone.
        await this.codexStopping;
        await this.callbacks.ensureCodex?.();
      },
    );
  }

  private sendToCodex(text: string, attachments: Attachment[], seq: number): void {
    if (clearsHistory(text)) {
      this.clearCodex();
      return;
    }
    if (!this.ensureCodex()) return;
    const runner = this.codex!;
    if (/^\/compact(?:\s|$)/.test(text.trim())) {
      // Codex's app-server has no slash commands: /compact is its own request.
      runner.compact();
    } else {
      runner.send(() => {
        // A skill or custom command by name, as Claude Code runs them; what Codex missed goes before it.
        const slash = codexSlash(text, accountsStore.dirs.claudeDir, this.workingDirectory());
        const handoff = this.takeHandoff('codex', seq);
        const input: CodexInput[] = [{ type: 'text', text: `${handoff ?? ''}${slash?.text ?? text}`, text_elements: [] }];
        if (slash?.skill) input.push({ type: 'skill', ...slash.skill });
        for (const a of attachments) {
          if (a.kind !== 'image') continue;
          // The bytes the client sent (it may have shrunk the image); else the upload on disk.
          if (a.data) input.push({ type: 'image', url: `data:${a.mediaType};base64,${a.data}` });
          else if (a.path) input.push({ type: 'localImage', path: a.path });
        }
        return input;
      });
    }
    this.setStatus('running');
    this.armStallWatchdog();
  }

  /** `/clear` or `/new` on Codex: the next message starts a new thread. */
  private clearCodex(): void {
    if (this.codex?.running) {
      this.appendEvent({
        type: 'status',
        status: this.status,
        detail: 'Codex is still working. Stop it, or wait for it to finish, then clear the conversation.',
      });
      return;
    }
    void this.codex?.stop();
    delete this.meta.codexThreadId;
    delete this.meta.codexForkPending;
    this.lostContext.delete('codex');
    // Nothing before this is owed to Codex any more.
    this.markSeen('codex', this.totalCount);
    this.callbacks.onMetaChanged();
    this.callbacks.log(`session ${this.meta.id} cleared its Codex conversation`);
    this.appendEvent({ type: 'status', status: this.status, detail: 'Started a new Codex conversation. The next message begins it.' });
    if (this.status === 'running') this.setStatus('idle');
  }

  /** The chat as the Codex runner sees it. */
  private codexHost(): CodexHost {
    return {
      meta: this.meta,
      workingDirectory: () => this.workingDirectory(),
      mcpServers: () => this.codexServers(),
      append: (event, call) => this.appendRunnerEvent(event, call),
      delta: (text) => this.callbacks.onDelta(this.meta.id, text),
      thinkingDelta: (text) => this.callbacks.onThinkingDelta?.(this.meta.id, text),
      metaChanged: () => this.callbacks.onMetaChanged(),
      retitle: (title) => this.engineNamed(title, 'Codex'),
      askPermission: (toolName, input) => this.askToolPermission(toolName, input),
      askQuestions: (questions) =>
        new Promise((resolve) => {
          this.raise(cardKey('questions', questions), (requestId) => ({ type: 'question_request', requestId, questions }), {
            isQuestion: true,
            settle: (allow, _message, answers) => resolve(allow && answers ? answers : null),
          });
        }),
      cancelPermissions: () => {
        for (const [requestId, pending] of [...this.pendingPermissions.entries()]) {
          if (!pending.isQuestion || pending.cancellable) this.resolvePermission(requestId, false, STOPPED);
        }
      },
      elicit: (request) => this.elicit(request),
      ...this.engineStarter(),
      touch: () => {
        this.lastTurnActivityAt = Date.now();
      },
      tokens: (usage, id?: string) => this.callbacks.onTokens?.(this.meta.id, usage, id),
      toolActivity: (update) => this.handleGeminiToolActivity(update),
      agentProgress: (id, lastTool) => this.noteRunnerAgentStep(id, lastTool),
      toolsCleared: () => this.clearToolTracking(),
      contextLost: (previous, why) => {
        this.lostContext.add('codex');
        this.appendEvent(
          why === 'fork'
            ? {
                type: 'status',
                status: this.status,
                detail: 'Codex could not branch the original conversation, so this fork starts a new Codex thread, told what happened in this chat.',
              }
            : {
                type: 'status',
                status: 'error',
                detail:
                  `Codex's earlier conversation (thread ${previous}) could not be reopened — continuing as a new ` +
                  'Codex thread, told what happened in this chat. The transcript above is preserved.',
              },
        );
      },
      turnEnded: (end) => {
        this.runnerTurnEnded('codex', {
          ...end,
          text: end.stopReason === 'compacted' && !end.text.trim() ? 'Compacted the conversation.' : end.text,
        });
        this.callbacks.onCodexTurnFinished?.(this.meta.id);
      },
      turnFailed: (failure) => this.codexTurnFailed(failure),
      models: (models) => this.callbacks.onCodexModels?.(models),
      rateLimits: (snapshot) => this.callbacks.onCodexRateLimits?.(this.meta.id, snapshot),
      log: (message) => this.callbacks.log(message),
    };
  }

  private codexTurnFailed(failure: CodexTurnFailure): void {
    const { message } = failure;
    this.callbacks.log(`session ${this.meta.id} Codex turn failed (${failure.kind}): ${message}`);
    this.mainTool = undefined;
    // Out of usage is waited out and retried (or rotated), as a Claude limit is.
    if (failure.kind === 'limit') {
      this.parkForCodexLimit(failure);
      return;
    }
    if (failure.kind === 'auth') {
      const moved = this.callbacks.onCodexAuthFailure?.(this.meta.id);
      if (this.status === 'running') this.status = 'error';
      if (moved?.switchedTo) {
        this.appendEvent({
          type: 'status',
          status: 'error',
          detail: `The ChatGPT login for this Codex account has expired. Switched to "${moved.switchedTo}" and continuing — you don't need to come back.`,
        });
        this.consecutiveRetries += 1;
        this.pending = { text: message, retryAt: moved.retryAt, attempts: this.consecutiveRetries };
        this.persistPending();
        this.scheduleRetry();
        return;
      }
      // No login is not momentary: asking again would fail the same way.
      this.appendEvent({
        type: 'status',
        status: 'error',
        detail: `Codex is not signed in on this server. Sign in with ChatGPT from the model menu, then send the message again. (${message})`,
        action: 'codexSignin',
        account: this.meta.codexAccount ?? null,
      });
      return;
    }
    // OpenAI's servers busy, or the app-server would not start: asked again, as Claude's are.
    if (failure.kind === 'overload') {
      this.status = 'error';
      this.parkForLimit(message, { overloaded: true });
    } else if (failure.opening) {
      this.status = 'error';
      this.parkForLimit(message, { launchFailed: true });
    } else this.setStatus('error', `Codex failed: ${message}`);
  }

  /**
   * Codex's usage limit is reached: wait for the window to reset, then carry
   * on -- or carry on at once on another Codex account with room. The same
   * promise a Claude chat makes at its limit. The reset comes from Codex's own
   * rate-limit report, else from the wait its error names, else a growing
   * fallback. When a Claude account has room, going back is offered.
   */
  private parkForCodexLimit(failure: CodexTurnFailure): void {
    const attempts = this.consecutiveRetries + 1;
    const offerClaude = this.callbacks.claudeHasRoom?.() === true;
    if (this.status === 'running') this.status = 'idle';
    if (attempts > MAX_ATTEMPTS) {
      this.consecutiveRetries = 0;
      this.pending = null;
      this.clearPersistedPending();
      this.callbacks.log(`session ${this.meta.id} giving up after ${MAX_ATTEMPTS} retries (Codex limit)`);
      this.appendEvent({
        type: 'status',
        status: 'error',
        detail: `Codex's usage limit was still reached after ${MAX_ATTEMPTS} automatic retries — giving up. Send the message again when you're ready.`,
        ...(offerClaude ? { action: 'claude' as const } : {}),
      });
      return;
    }
    const now = Date.now();
    // Codex's own report from this turn, else the last reading of the account.
    const reported = failure.resetAt ?? this.callbacks.codexQuotaBack?.(this.meta.id) ?? null;
    const named = geminiWaitFrom(failure.message);
    const ownResetAt =
      reported !== null && reported > now
        ? reported + 30_000
        : named !== null
          ? now + named + 30_000
          : now + Math.min(GEMINI_QUOTA_FALLBACK_MS * attempts, GEMINI_QUOTA_MAX_WAIT_MS);
    // Pending before rotating, so a switch tears the old app-server down without a second notice.
    this.pending = { text: failure.message, retryAt: ownResetAt, attempts };
    const decision = this.callbacks.onCodexLimited?.(ownResetAt, this.meta.id) ?? { retryAt: ownResetAt, switchedTo: null, why: 'single-account' };
    this.consecutiveRetries = attempts;
    this.pending = { text: failure.message, retryAt: decision.retryAt, attempts };
    this.persistPending();
    const when = new Date(decision.retryAt).toISOString();
    this.callbacks.log(
      `session ${this.meta.id} Codex limit reached; retry #${attempts} at ${when} ` +
        `(${reported !== null && reported > now ? 'rate-limit report' : named !== null ? 'error message' : 'fallback'}` +
        `${decision.switchedTo ? `, switched to ${decision.switchedTo}` : ''})`,
    );
    const detail = decision.switchedTo
      ? `Codex's usage limit is reached. Switched to ChatGPT account "${decision.switchedTo}" and continuing — you don't need to come back.`
      : decision.why === 'all-limited'
        ? `Codex's usage limit is reached on every ChatGPT account. Waiting until ${when}, then continuing automatically.`
        : decision.why === 'cooldown'
          ? `Codex's usage limit is reached. Another switch just happened, retrying at ${when}.`
          : decision.why === 'cooldown-limited'
            ? `Codex's usage limit is reached on this ChatGPT account too. Waiting for the switch to settle, then trying another at ${when}.`
            : `Codex's usage limit is reached. Waiting until ${when}, then continuing automatically.`;
    this.appendEvent({ type: 'status', status: 'error', detail, ...(!decision.switchedTo && offerClaude ? { action: 'claude' as const } : {}) });
    this.scheduleRetry();
  }

  /** A tool permission outside the SDK's canUseTool (Gemini's): the chat's mode decides, else the person. */
  private askToolPermission(toolName: string, input: Record<string, unknown>): Promise<boolean> {
    // Antigravity asks for every step, so a line per step only repeated the
    // tool card above it: allowed quietly, as Claude's bypass mode is.
    if (this.meta.autoApprove) return Promise.resolve(true);
    if (this.meta.permissionMode === 'bypassPermissions') return Promise.resolve(true);
    return new Promise((resolve) => {
      this.raise(cardKey(toolName, input), (requestId) => ({ type: 'permission_request', requestId, toolName, input }), {
        isQuestion: false,
        settle: (allow) => resolve(allow),
      });
    });
  }

  /**
   * Move the chat to the other engine. Each keeps its own conversation; the
   * one taking over is told, with the next message, what happened here since
   * it last ran. A turn parked for a limit continues there at once: that is
   * what "Continue on Gemini" asks for.
   */
  setEngine(engine: Engine): void {
    const from = this.engine;
    if (engine === from) return;
    // A parked turn is waiting, not working, even where its status still says
    // running (a stall, or a turn restored after a restart): moving it on is
    // exactly what "Continue on Claude" and "Continue on Gemini" are for.
    const turnRunning = this.status === 'running' && !this.pending;
    if (turnRunning || activeAgents(this.agents, Date.now()).length > 0 || this.gemini?.running || this.codex?.running) {
      throw new Error('This chat is working. Stop it, or wait for it to finish, before moving it to another engine.');
    }
    // The engine being left has seen everything up to here.
    this.markSeen(from, this.totalCount);
    if (from === 'gemini') {
      void this.gemini?.stop();
      this.clearToolTracking();
    } else if (from === 'codex') {
      void this.codex?.stop();
      this.clearToolTracking();
    } else {
      this.disposeActiveQuery();
    }
    const parked = this.pending !== null;
    if (parked) {
      this.stopStatusWatch();
      this.namedIncident = null;
      if (this.retryTimer) {
        clearTimeout(this.retryTimer);
        this.retryTimer = null;
      }
      this.pending = null;
      this.consecutiveRetries = 0;
      this.clearPersistedPending();
    }
    if (engine === 'claude') delete this.meta.engine;
    else this.meta.engine = engine;
    this.callbacks.onMetaChanged();
    this.callbacks.log(`session ${this.meta.id} moved from ${from} to ${engine}`);
    if (this.status === 'error') this.status = 'idle';
    const returning = Boolean(
      engine === 'claude' ? this.meta.sdkSessionId : engine === 'gemini' ? this.meta.geminiSessionId : this.meta.codexThreadId,
    );
    this.appendEvent({
      type: 'status',
      status: this.status,
      detail: `${returning ? 'Back on' : 'Now on'} ${ENGINE_NAMES[engine]}.`,
    });
    if (parked) this.sendMessage(RESUME_MESSAGE);
  }

  /**
   * Is this session actually doing anything?
   *
   * `status` is not the answer. A turn that dispatches async subagents gets its
   * result and is marked idle while the subagents carry on working -- one
   * session here sat "idle" for twenty-three minutes and then produced a result.
   * Two decisions trusted the status and were wrong for exactly those sessions:
   * a daemon restart queued only the turns marked running, so the rest were
   * killed with nothing scheduled and had to be restarted by hand, and an
   * upgrade waiting for a quiet moment thought the machine was already quiet.
   */
  get busy(): boolean {
    if (this.status === 'running') return true;
    const now = Date.now();
    if (activeAgents(this.agents, now).length > 0) return true;
    // Nothing named as an agent, but the SDK is still talking to us: background
    // tasks report through the same channel and are just as much work in flight.
    return this.lastSdkActivityAt > 0 && now - this.lastSdkActivityAt < AGENT_ACTIVE_MS;
  }

  /**
   * Can this chat be closed here and opened by another daemon with nothing
   * lost? Stricter than `!busy`: also no agent or background command, however
   * quiet, and no card an engine waits on. A turn waiting for a limit is only a
   * time on disk, though it shows as running.
   */
  get movable(): boolean {
    if ([...this.pendingPermissions.values()].some((p) => !p.movable)) return false;
    if ((this.hasLevelSignal && this.agents.size > 0) || this.liveAgents.list().length > 0 || this.liveAgents.listCommands().length > 0) return false;
    if (this.pending) return this.retryTimer !== null;
    return !this.busy;
  }

  /** Has it anything open that ends with this process? */
  get open(): boolean {
    return this.activeQuery !== null || this.gemini !== null || this.codex !== null || !this.movable;
  }

  /** The process that ran this chat died with its turn under way: carry on, as after a restart. */
  resumeLost(): void {
    if (fs.existsSync(pendingTurnPath(this.meta.id))) return this.restorePending();
    this.status = 'running';
    if (this.parkForRestart()) this.scheduleRetry();
  }

  /**
   * What is running, as the owner would count it. Unlike `busy` it goes by
   * what Claude reports starting and ending, so it does not lapse when agents
   * are quiet.
   */
  /** Everything at work here, for comparing with the board. */
  get running(): Running {
    return { agents: this.liveAgents.list(), commands: this.liveAgents.listCommands(), inTurn: this.status === 'running' };
  }

  /** What the main agent itself is doing: the tool it used last this turn, and since when. */
  get mainWork(): { startedAt: number; lastTool?: string } {
    return { startedAt: this.turnAt, ...(this.mainTool ? { lastTool: this.mainTool } : {}) };
  }

  /** One agent's events since `sinceSeq`, by its task id. */
  agentLog(agentId: string, sinceSeq: number): AgentLog {
    const call = this.liveAgents.callOf(agentId);
    const kept = (call ? this.agentEvents.get(call) : undefined) ?? [];
    // From before this server started: what of it is still in memory. It was
    // labelled by the end of its call, the one label no two agents share.
    const label = call ? agentTag(undefined, call) : undefined;
    const from = kept[0]?.seq ?? Infinity;
    const older = label ? this.tail.filter((e) => e.seq < from && 'agent' in e.event && e.event.agent === label) : [];
    const all = [...older, ...kept];
    return {
      events: all.filter((e) => e.seq > sinceSeq),
      done: this.liveAgents.isDone(agentId),
      hasEarlier: kept.length >= MAX_AGENT_EVENTS || older.length > 0,
    };
  }

  get activity(): ChatActivity {
    const agents = this.liveAgents.list();
    const ids = new Set(agents.map((a) => a.id));
    const background = this.hasLevelSignal
      ? [...this.agents.values()].filter((a) => a.kind !== 'local_agent' && !ids.has(a.id)).length
      : 0;
    return { running: this.status === 'running', agents: agents.length, background };
  }

  /** The config dir this chat runs on; null is the default ~/.claude. */
  get account(): string | null {
    return this.callbacks.accountFor ? this.callbacks.accountFor(this.meta.id) : accountsStore.active;
  }

  /** Epoch ms a parked turn will be retried, or null. Surfaced in SessionInfo. */
  get retryAt(): number | null {
    return this.pending?.retryAt ?? null;
  }

  /**
   * Hold a turn the plan limit rejected and schedule a retry.
   *
   * The limit arrives as a normal `result` message, not an exception, so the
   * turn just ends with no answer — which is exactly why nothing used to retry.
   */
  private parkForLimit(
    text: string,
    opts: { stalled?: boolean; overloaded?: boolean; launchFailed?: boolean } = {},
  ): void {
    const attempts = this.consecutiveRetries + 1;
    const maxAttempts = opts.overloaded
      ? MAX_OVERLOAD_ATTEMPTS
      : opts.launchFailed
        ? MAX_LAUNCH_ATTEMPTS
        : MAX_ATTEMPTS;
    if (attempts > maxAttempts) {
      this.consecutiveRetries = 0;
      // Stop rather than loop: whatever keeps failing is not clearing on its own.
      // Name the actual cause. Reporting a stall as a rate limit sent someone
      // looking at their quota for two hours while the real problem was a query
      // that had stopped answering.
      const cause = opts.stalled
        ? 'stopped responding'
        : opts.overloaded
          ? 'overloaded'
          : opts.launchFailed
            ? 'could not start'
            : 'rate limited';
      this.callbacks.log(
        `session ${this.meta.id} giving up after ${maxAttempts} retries (${cause})`,
      );
      this.pending = null;
      this.clearPersistedPending();
      this.stopStatusWatch();
      this.namedIncident = null;
      if (this.engine !== 'claude') {
        // Nothing runs a Gemini or Codex turn now: say so, or the chat reads as working for ever.
        void this.gemini?.stop();
        void this.codex?.stop();
        this.status = 'error';
      }
      this.appendEvent({
        type: 'status',
        status: 'error',
        detail: opts.stalled
          ? `This turn stopped responding and did not recover after ${maxAttempts} automatic restarts — giving up. This is not a rate limit. Send the message again when you're ready.`
          : opts.overloaded
            ? `${ENGINE_NAMES[this.engine]}'s servers were still overloaded after ${maxAttempts} automatic retries over ${humanSpan(maxAttempts * OVERLOAD_RETRY_MS)} — giving up. This is not a rate limit and not your quota. Send the message again when you're ready.`
            : opts.launchFailed
              ? `${LAUNCHER_NAMES[this.engine]} still could not be started after ${maxAttempts} attempts — giving up. Send the message again when you're ready.`
              : `Still rate limited after ${maxAttempts} automatic retries — giving up. Send the message again when you're ready.`,
        ...(!opts.stalled && !opts.overloaded && !opts.launchFailed && this.engine === 'claude' ? this.offerOtherEngine() : {}),
      });
      return;
    }
    // A stall is not evidence of a limit, so don't wait for a window reset that
    // may not be the cause; retry soon and let the outcome tell us.
    const plan = opts.stalled
      ? { at: Date.now() + STALL_RETRY_MS, source: 'stall' as const }
      : opts.overloaded
      ? { at: Date.now() + OVERLOAD_RETRY_MS, source: 'overload' as const }
      : opts.launchFailed
      ? { at: Date.now() + LAUNCH_RETRY_MS, source: 'launch' as const }
      : planRetry({
          windows: this.callbacks.rateLimitWindows(this.meta.id),
          text,
          now: Date.now(),
          attempts,
          sessionId: this.meta.id,
        });
    // Neither a stall nor an overload is a limit, so neither may mark the
    // account spent or rotate off it. An overload especially: it is server-wide,
    // so moving accounts cannot help and would spend a switch that a genuinely
    // rate-limited session elsewhere needs.
    const decision = opts.stalled
      ? { retryAt: plan.at, switchedTo: null as string | null, why: 'stalled' }
      : opts.overloaded
        ? { retryAt: plan.at, switchedTo: null as string | null, why: 'overloaded' }
        : opts.launchFailed
          ? { retryAt: plan.at, switchedTo: null as string | null, why: 'launch-failed' }
          : this.callbacks.onLimited(plan.at, this.meta.id);
    if (opts.stalled || opts.launchFailed) {
      // Tear the query down before retrying into it.
      //
      // The retry goes through sendMessage, which reuses whatever query is
      // installed -- and a stalled one is installed and not answering. So
      // "restart and continue" was pushed into a queue nobody was reading, the
      // watchdog fired twenty minutes later, and the session repeated that five
      // times over two hours before giving up. A stall is exactly the case
      // where the existing query cannot be reused.
      this.disposeActiveQuery();
      void this.gemini?.stop();
      void this.codex?.stop();
    }
    this.consecutiveRetries = attempts;
    this.pending = { text, retryAt: decision.retryAt, attempts };
    this.persistPending();
    this.callbacks.log(
      `session ${this.meta.id} ${opts.stalled ? 'stopped responding' : opts.overloaded ? 'overloaded' : 'rate limited'}; ` +
        `retry #${attempts} at ${new Date(decision.retryAt).toISOString()} ` +
        `(${plan.source}${decision.switchedTo ? `, switched to ${decision.switchedTo}` : ''})`,
    );
    // Out of Claude with nowhere left to switch to: offer Gemini, when it is
    // signed in here. Offered, not done -- the person decides.
    const offer =
      !opts.stalled && !opts.overloaded && !opts.launchFailed && !decision.switchedTo && offersGemini(decision.why) && this.engine === 'claude'
        ? this.offerOtherEngine()
        : {};
    this.appendEvent({
      type: 'status',
      status: 'error',
      detail: limitNotice(decision, new Date(decision.retryAt).toISOString(), this.engine),
      ...offer,
    });
    this.scheduleRetry();
    // Anthropic's status page says nothing about Google's servers.
    if (opts.overloaded && this.engine === 'claude') this.watchStatusPage();
  }

  /** Out of Claude: offer Gemini when it is signed in here, else Codex. Offered, never done for you. */
  private offerOtherEngine(): { action?: 'gemini' | 'codex' } {
    if (this.callbacks.geminiAvailable?.() === true) return { action: 'gemini' };
    if (this.callbacks.codexAvailable?.() === true) return { action: 'codex' };
    return {};
  }

  /**
   * Gemini's quota is used up: wait for it to come back, then carry on.
   *
   * The same promise a Claude chat makes at its limit -- the turn is kept (and
   * survives a daemon restart), retried when the quota resets, and given up
   * after MAX_ATTEMPTS. The reset comes from Antigravity's own quota report,
   * else from the wait its error names, else a growing fallback. When a Claude
   * account has room, going back to Claude is offered, never done for you.
   */
  private parkForGeminiQuota(message: string): void {
    const attempts = this.consecutiveRetries + 1;
    const offerClaude = this.callbacks.claudeHasRoom?.() === true;
    if (this.status === 'running') this.status = 'idle';
    if (attempts > MAX_ATTEMPTS) {
      this.consecutiveRetries = 0;
      this.pending = null;
      this.clearPersistedPending();
      this.callbacks.log(`session ${this.meta.id} giving up after ${MAX_ATTEMPTS} retries (Gemini quota)`);
      this.appendEvent({
        type: 'status',
        status: 'error',
        detail: `Gemini's quota was still used up after ${MAX_ATTEMPTS} automatic retries — giving up. Send the message again when you're ready.`,
        ...(offerClaude ? { action: 'claude' as const } : {}),
      });
      return;
    }
    const now = Date.now();
    const activeGeminiModel = this.gemini?.currentModel ?? (this.meta.geminiModel ? splitGeminiModelId(this.meta.geminiModel).model : undefined);
    const reported = this.callbacks.geminiQuotaBack?.(activeGeminiModel, this.meta.id) ?? null;
    const named = geminiWaitFrom(message);
    const ownResetAt =
      reported !== null && reported > now
        ? reported + 30_000
        : named !== null
          ? now + named + 30_000
          : now + Math.min(GEMINI_QUOTA_FALLBACK_MS * attempts, GEMINI_QUOTA_MAX_WAIT_MS);
    // Mark pending before rotating so setOwnAccount -> parkForAccountSwitch tears
    // down the old agy process without emitting a duplicate switch notice.
    this.pending = { text: message, retryAt: ownResetAt, attempts };
    const decision = this.callbacks.onGeminiLimited?.(ownResetAt, this.meta.id, activeGeminiModel)
      ?? { retryAt: ownResetAt, switchedTo: null, why: 'single-account' };
    this.consecutiveRetries = attempts;
    this.pending = { text: message, retryAt: decision.retryAt, attempts };
    this.persistPending();
    this.callbacks.log(
      `session ${this.meta.id} Gemini quota used up; retry #${attempts} at ${new Date(decision.retryAt).toISOString()} ` +
        `(${reported !== null && reported > now ? 'quota report' : named !== null ? 'error message' : 'fallback'}` +
        `${decision.switchedTo ? `, switched to ${decision.switchedTo}` : ''})`,
    );
    const detail = decision.switchedTo
      ? `Gemini's quota is used up. Switched to Google account "${decision.switchedTo}" and continuing — you don't need to come back.`
      : decision.why === 'all-limited'
        ? `Gemini's quota is used up across all Google accounts. Waiting until ${new Date(decision.retryAt).toISOString()}, then continuing automatically.`
        : decision.why === 'cooldown'
          ? `Gemini's quota is used up. Another switch just happened, retrying at ${new Date(decision.retryAt).toISOString()}.`
          : decision.why === 'cooldown-limited'
            ? `Gemini's quota is used up on this Google account too. Waiting for the switch to settle, then trying another at ${new Date(decision.retryAt).toISOString()}.`
            : `Gemini's quota is used up. Waiting until ${new Date(decision.retryAt).toISOString()}, then continuing automatically.`;
    this.appendEvent({
      type: 'status',
      status: 'error',
      detail,
      ...(!decision.switchedTo && offerClaude ? { action: 'claude' as const } : {}),
    });
    this.scheduleRetry();
  }

  /**
   * Ask the status page what is wrong, and stop waiting when it says it is over.
   *
   * Two jobs, one request. It names the incident in the panel so the failure
   * reads as an outage with a scope rather than something this session did; and
   * when the incident closes it resumes immediately instead of sitting out the
   * rest of the interval -- which for a three-hour outage is the difference
   * between coming back to finished work and to a turn that waited two more
   * minutes for no reason.
   *
   * Everything here is best-effort. A page that will not answer must leave the
   * retry exactly as it was, because the retry is what actually recovers the
   * work.
   */
  private watchStatusPage(): void {
    this.stopStatusWatch();
    const poll = async (): Promise<void> => {
      if (!this.pending) {
        this.stopStatusWatch();
        return;
      }
      const incidents = await this.callbacks.fetchOpenIncidents();
      // null is "we could not find out", which must not read as "all clear".
      if (incidents === null) return;
      if (incidents.length > 0) {
        const notice = incidentNotice(incidents);
        const worstId = incidents.length === 1 ? incidents[0].id : (notice ?? '');
        if (notice && this.namedIncident !== worstId) {
          this.namedIncident = worstId;
          this.appendEvent({ type: 'status', status: 'error', detail: notice });
        }
        return;
      }
      // Nothing open. Only meaningful if there was something open before: with
      // no incident ever posted -- which is the common case for a short
      // overload -- this says nothing and the ordinary retry stands.
      if (!this.namedIncident) return;
      this.callbacks.log(
        `session ${this.meta.id} status page reports the incident resolved; retrying now`,
      );
      this.namedIncident = null;
      this.stopStatusWatch();
      if (this.retryTimer) {
        clearTimeout(this.retryTimer);
        this.retryTimer = null;
      }
      this.appendEvent({
        type: 'status',
        status: 'error',
        detail: `Anthropic reports the incident resolved. Sending "${RESUME_MESSAGE}" now.`,
      });
      this.runPendingRetry();
    };
    void poll();
    this.statusTimer = setInterval(() => void poll(), STATUS_POLL_MS);
    this.statusTimer.unref();
  }

  private stopStatusWatch(): void {
    if (this.statusTimer) {
      clearInterval(this.statusTimer);
      this.statusTimer = null;
    }
  }

  /**
   * Watch for a turn that has gone silent.
   *
   * The daemon had no turn timeout at all, so a query that hung left the session
   * "running" indefinitely: no result, no error, nothing in the panel to say it
   * had stopped. Parking a stalled turn turns that into a retry that continues
   * the work, and MAX_ATTEMPTS bounds it.
   */
  private armStallWatchdog(): void {
    this.clearStallWatchdog();
    this.lastTurnActivityAt = Date.now();
    this.stallTimer = setInterval(() => {
      if (this.status !== 'running') {
        this.clearStallWatchdog();
        return;
      }
      const silent = Date.now() - this.lastTurnActivityAt;
      if (silent < STALL_MS) return;
      this.clearStallWatchdog();
      this.callbacks.log(
        `session ${this.meta.id} stalled: no SDK activity for ${Math.round(silent / 60000)}m — queueing a retry`,
      );
      this.parkForLimit('', { stalled: true });
    }, 60_000);
    this.stallTimer.unref();
  }

  private clearStallWatchdog(): void {
    if (this.stallTimer) {
      clearInterval(this.stallTimer);
      this.stallTimer = null;
    }
  }

  /** (Re)arm the retry timer from this.pending. Safe to call repeatedly. */
  scheduleRetry(): void {
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    if (!this.pending) return;
    const delay = Math.max(0, this.pending.retryAt - Date.now());
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.runPendingRetry();
    }, delay);
    // Don't hold the daemon open solely for a retry; it is a long-lived process
    // anyway, and an unref'd timer still fires while it runs.
    this.retryTimer.unref();
  }

  /**
   * Send "restart and continue" as an ordinary message.
   *
   * This is exactly what the user did by hand, and going through sendMessage
   * means the transcript records it, the SDK query is created the usual way, and
   * the model continues from the conversation it can already see. It replaced a
   * bespoke path that replayed the original envelope — which made the work start
   * over rather than continue — and a hand-written continuation prompt.
   */
  /**
   * Name the session after what it has become about.
   *
   * Fire and forget: a tab name is a nicety, and nothing here may delay a turn,
   * fail one, or hold a reference that keeps the session alive. It runs on the
   * session's own account with tools switched off -- about a fortieth of an
   * ordinary turn -- and asks again only once the work has moved on.
   */
  /** The model call behind a name; a field so a test can script its answers. */
  private namer: typeof generateTitle = generateTitle;

  private async maybeRetitle(): Promise<void> {
    if (
      !titleIsDue({
        turns: this.meta.turns ?? 0,
        titledAt: this.meta.titledAt,
        titleSetByUser: this.meta.titleSetByUser,
        parked: Boolean(this.pending),
      })
    ) {
      return;
    }

    const configDir = this.titleConfigDir();
    if (configDir === undefined) {
      // Nowhere to ask: the engine's own name stands in (taken when it came).
      return;
    }
    const files = allLogFiles(this.meta.id);
    const window = namingWindow(this.totalCount, this.meta.clearedAt);
    const spread = window.spread.flatMap(([from, to]) => readRange(files, from, to));
    const opening = readRange(files, ...window.opening).map((e) => e.event);
    const recent = this.eventsSince(0, 150).events.map((e) => e.event);
    const exchanges = pickExchanges(opening, recent);
    const both = [...spread.map((e) => e.event), ...recent];
    const vocabulary = sessionVocabulary(both);
    const branches = sessionBranches(both);
    const issue = sessionIssue(both);
    // Nothing generated yet for this conversation -- new, or just cleared -- so
    // there is no learned name to protect and the first answer is taken as is.
    const firstNaming = this.meta.titledAt === undefined;
    // Recorded before the call, not after: if it fails, the next attempt should
    // wait for the work to move again rather than retrying every turn.
    this.meta.titledAt = Date.now();
    this.callbacks.onMetaChanged();

    const project = path.basename(this.meta.cwd);
    const name = await this.namer({
      exchanges,
      vocabulary,
      branches,
      issue,
      // Told what it is called now, so a session that simply carried on keeps
      // the name rather than being reworded around the same subject.
      // Without its tag: shown `blp|X`, the namer answered `Blp|X` and the tag
      // went on twice.
      current: withoutTag(this.meta.title),
      // Placeholders the chat was created with are not subjects it covered.
      past: (this.meta.pastTitles ?? []).filter((t) => t.includes('|')).map(withoutTag),
      siblings: this.callbacks.siblingTitles(this.meta.id, this.meta.cwd),
      project,
      configDir,
      // Somewhere other than the session's own directory: this leaves a
      // throwaway transcript behind, and the importer lists transcripts by cwd.
      cwd: os.homedir(),
      ...(claudeExecutable() ? { claudeBin: claudeExecutable() as string } : {}),
    });
    if (!name) {
      // The titler could not answer: a chat never named takes its engine's name rather than none.
      const engineTitle = this.engine === 'claude' ? undefined : this.engineTitle;
      if (firstNaming && engineTitle) this.takeEngineTitle(engineTitle.name, engineTitle.by, true);
      return;
    }
    // The project tag is prepended here rather than asked for: the directory
    // already knows it, and a tab strip full of sessions needs the three
    // letters that say which project before the words that say which work.
    // Stripped here too, not only in cleanTitle: this is where the one tag goes
    // on, so this is where a second one is kept off, whatever the namer is.
    const title = composeTitle(projectTag(this.meta.cwd), withoutTag(name));
    const decision = decideRename(
      {
        current: this.meta.title,
        past: this.meta.pastTitles ?? [],
        pending: this.meta.pendingTitle,
        firstNaming,
      },
      title,
    );
    if (!decision.rename) {
      // Held, or let go: either way the pending proposal is whatever this look
      // left, so a detour cannot sit waiting to be confirmed by a later one.
      if (this.meta.pendingTitle !== decision.pending) {
        if (decision.pending) this.meta.pendingTitle = decision.pending;
        else delete this.meta.pendingTitle;
        this.callbacks.onMetaChanged();
      }
      return;
    }
    this.callbacks.log(`session ${this.meta.id} named itself "${title}" (${decision.reason})`);
    // The placeholder a session was created with is not a name it wore.
    if (!firstNaming) {
      this.meta.pastTitles = rememberTitle(this.meta.pastTitles ?? [], this.meta.title);
    }
    delete this.meta.pendingTitle;
    this.meta.title = title;
    this.callbacks.onRetitled();
  }

  private runPendingRetry(): void {
    const pending = this.pending;
    if (!pending) return;
    // Whatever the outcome, nothing is parked after this: stop asking.
    this.stopStatusWatch();
    this.namedIncident = null;
    const activeGeminiModel = this.gemini?.currentModel ?? (this.meta.geminiModel ? splitGeminiModelId(this.meta.geminiModel).model : undefined);
    const switched =
      this.engine === 'gemini'
        ? (this.callbacks.beforeGeminiRetry?.(this.meta.id, activeGeminiModel) ?? null)
        : this.engine === 'codex'
          ? (this.callbacks.beforeCodexRetry?.(this.meta.id) ?? null)
          : this.callbacks.beforeRetry(this.meta.id);
    this.callbacks.log(
      `session ${this.meta.id} sending "${RESUME_MESSAGE}" (attempt ${pending.attempts}` +
        `${switched ? `, on account ${switched}` : ''})`,
    );
    // Clear first: sendMessage cancels anything pending, and that cancellation
    // would otherwise announce itself in the panel as if the user had intervened.
    this.pending = null;
    this.clearPersistedPending();
    this.sendMessage(RESUME_MESSAGE);
  }

  private cancelPendingRetry(reason: string): void {
    this.stopStatusWatch();
    this.namedIncident = null;
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    if (!this.pending) return;
    this.pending = null;
    this.consecutiveRetries = 0;
    this.clearPersistedPending();
    this.callbacks.log(`session ${this.meta.id} queued retry cancelled: ${reason}`);
    this.appendEvent({
      type: 'status',
      status: 'error',
      detail: `Queued retry cancelled (${reason}).`,
    });
  }

  /**
   * Queue an in-flight turn so a daemon restart continues it instead of losing it.
   *
   * shutdown() disposes every session, which closes the SDK query and aborts
   * whatever it was doing. Nothing used to record that: a long agentic turn
   * simply stopped, with no result, no error and nothing to resume from — the
   * work looked dead, because it was. Restarts are routine (upgrades, protocol
   * bumps, crashes), so this is the common case, not an edge one.
   *
   * Reuses the same pending-turn file the rate-limit path writes, so startup
   * re-arms it exactly as it re-arms a limited turn. Returns whether anything
   * was queued.
   */
  parkForRestart(): boolean {
    // Wider than `busy`, which lets an upgrade go ahead: a background command
    // can run for an hour without a word, and dies with the restart all the same.
    const quietWork = this.hasLevelSignal && this.agents.size > 0;
    if (!this.busy && !quietWork) return false;
    if (this.pending) return true; // already queued for a limit or a stall
    this.pending = {
      text: 'daemon restart',
      retryAt: Date.now() + RESTART_RESUME_MS,
      attempts: 0,
    };
    this.persistPending();
    this.appendEvent({
      type: 'status',
      status: 'error',
      detail: `The daemon restarted mid-turn. "${RESUME_MESSAGE}" will be sent automatically once it is back — you don't need to come back.`,
    });
    return true;
  }

  /**
   * Queue a turn that an account switch is about to cut off.
   *
   * Rotating on a rate limit disposes every session's query, not just the one
   * that was refused -- they all share the account. Only the refused session was
   * parked, so the others were killed mid-turn with nothing scheduled: no
   * error, no retry, no notice. Three sessions were left dead this way in one
   * evening and restarted by hand, twice each, because the first message after
   * a dead query returns error_during_execution.
   *
   * @returns true when a turn was queued.
   */
  parkForAccountSwitch(retryAt: number, account: string | null, reason: string, forEngine: Engine = 'claude'): boolean {
    if (this.engine !== forEngine) return false;
    if (!this.busy) return false;
    if (this.pending) return true; // the session that was refused, already queued
    this.pending = { text: 'account switch', retryAt, attempts: 0 };
    this.persistPending();
    this.appendEvent({
      type: 'status',
      status: 'error',
      detail:
        `This chat moved to ${account ? `account "${account}"` : 'another account'} mid-turn (${reason}). ` +
        `This turn will continue automatically — you don't need to come back.`,
    });
    this.scheduleRetry();
    return true;
  }

  /**
   * Move the chat to another folder. The next turn starts there, with the
   * whole conversation: the SDK transcript is found wherever it was written
   * and copied to where the new folder expects it (ensureSdkTranscript), the
   * same way a switch of account keeps it.
   *
   * Refused mid-turn: the tools in flight are working in the old folder.
   */
  moveTo(cwd: string): void {
    if (this.status === 'running' || this.busy) {
      throw new Error('This chat is working. Stop it, or wait for it to finish, before moving it.');
    }
    if (cwd === this.meta.cwd) return;
    const from = this.meta.cwd;
    this.meta.cwd = cwd;
    this.cwdChecked = false;
    this.effectiveCwd = '';
    this.disposeActiveQuery();
    void this.gemini?.stop();
    void this.codex?.stop();
    this.callbacks.onMetaChanged();
    this.callbacks.log(`session ${this.meta.id} moved from ${from} to ${cwd}`);
    this.appendEvent({ type: 'status', status: this.status, detail: `Working folder changed to ${cwd}. The next message runs there.` });
  }

  /** Called by the daemon at startup for sessions with a parked turn on disk. */
  restorePending(): void {
    try {
      const raw = JSON.parse(fs.readFileSync(pendingTurnPath(this.meta.id), 'utf8')) as PendingTurn;
      if (!raw || typeof raw.retryAt !== 'number') return;
      this.pending = raw;
      this.consecutiveRetries = typeof raw.attempts === 'number' ? raw.attempts : 0;
      // A Gemini turn has no query to come back to: nothing runs until the
      // retry sends, which sets running itself. Shown running meanwhile, a
      // quota wait of hours read as working and refused "Continue on Claude".
      if (this.engine === 'claude') this.status = 'running';
      this.scheduleRetry();
      this.callbacks.log(
        `session ${this.meta.id} has a queued turn; retry at ${new Date(raw.retryAt).toISOString()}`,
      );
    } catch {
      this.clearPersistedPending();
    }
  }

  private persistPending(): void {
    if (!this.pending) return;
    try {
      fs.writeFileSync(pendingTurnPath(this.meta.id), JSON.stringify(this.pending));
    } catch {
      // A parked turn that can't be persisted still retries in-process; it just
      // won't survive a daemon restart. Not worth failing the session over.
    }
  }

  private clearPersistedPending(): void {
    try {
      fs.unlinkSync(pendingTurnPath(this.meta.id));
    } catch {
      // already gone
    }
  }

  /**
   * Stop one running subagent.
   *
   * Reached through a structural check: stopTask is recent, and an SDK without
   * it must degrade to "cannot stop" rather than throwing at the user.
   */
  async stopAgent(taskId: string): Promise<{ ok: boolean; error?: string }> {
    const q = this.activeQuery as unknown as { stopTask?: (id: string) => Promise<void> } | null;
    if (typeof q?.stopTask !== 'function') {
      return { ok: false, error: 'This Claude Code version cannot stop an individual subagent.' };
    }
    try {
      await q.stopTask(taskId);
      this.callbacks.log(`session ${this.meta.id} stopped subagent ${taskId}`);
      // The CLI emits a fresh task set of its own accord; nothing to update here.
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async interrupt(): Promise<void> {
    // Also drop a queued retry — "stop" must mean stop, including hours from now.
    if (this.pending) this.cancelPendingRetry('interrupted');
    if (this.engine === 'gemini') {
      this.gemini?.cancel();
      // A turn agy is answering ends through session/cancel. With none -- a
      // parked turn, or a runner stopped by the stall watchdog -- nothing else
      // would ever take the chat out of running.
      if (!this.gemini?.running && this.status === 'running') this.setStatus('idle', 'Stopped.');
      return;
    }
    if (this.engine === 'codex') {
      this.codex?.cancel();
      // A turn Codex is running ends through turn/interrupt; with none, nothing else would.
      if (!this.codex?.running && this.status === 'running') this.setStatus('idle', 'Stopped.');
      return;
    }
    await this.activeQuery?.interrupt();
  }

  /**
   * Super bypass. Bypass mode does not skip a hook's "ask" (the owner's own
   * ask-risky-shell hook puts docker rm, kill, ssh and the like back in front
   * of him), so chats in bypass still stopped and waited. With this on, those
   * are allowed here, each one noted in the chat; anything already waiting is
   * allowed at once. Questions Claude asks are never answered for you.
   */
  async setAutoApprove(on: boolean): Promise<void> {
    if (on) this.meta.autoApprove = true;
    else delete this.meta.autoApprove;
    this.callbacks.onMetaChanged();
    if (on) {
      if (this.meta.permissionMode !== 'bypassPermissions') await this.setPermissionMode('bypassPermissions');
      else for (const [requestId, pending] of [...this.pendingPermissions.entries()]) if (!pending.isQuestion) this.resolvePermission(requestId, true);
    }
  }

  async setPermissionMode(mode: NonNullable<SessionMeta['permissionMode']>): Promise<void> {
    this.meta.permissionMode = mode;
    // Leaving bypass leaves super bypass too: it only ever meant "bypass, and more".
    if (mode !== 'bypassPermissions' && this.meta.autoApprove) delete this.meta.autoApprove;
    this.callbacks.onMetaChanged();
    // Bypass mode stops future canUseTool prompts; unblock any prompt that is
    // already waiting, otherwise the turn stays parked on a stale question.
    if (mode === 'bypassPermissions') {
      for (const [requestId, pending] of [...this.pendingPermissions.entries()]) {
        // Never auto-answer actual questions — only tool permissions.
        if (!pending.isQuestion) this.resolvePermission(requestId, true);
      }
    }
    try {
      await this.gemini?.setMode(mode);
      await this.activeQuery?.setPermissionMode(mode);
    } catch (err) {
      // Surface instead of dying as an unhandled rejection; keep this.status
      // untouched — this is a mode-switch failure, not a session failure.
      this.appendEvent({
        type: 'status',
        status: this.status,
        detail: `Could not switch permission mode: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  async setOptions(opts: {
    model?: string | null;
    effort?: NonNullable<SessionMeta['effort']> | null;
  }): Promise<void> {
    if (this.engine === 'codex') {
      // Codex's model and effort are its own, sent with each turn; Claude's wait for the chat to come back.
      if (opts.model !== undefined) {
        if (opts.model && opts.model !== 'default') {
          this.meta.codexModel = opts.model;
          // An effort the newly chosen model does not offer would be refused.
          if (opts.effort === undefined && this.meta.codexEffort) {
            const known = this.callbacks.codexModels?.().find((m) => m.value === opts.model);
            if (known?.effortLevels && !known.effortLevels.includes(this.meta.codexEffort)) delete this.meta.codexEffort;
          }
        } else delete this.meta.codexModel;
      }
      if (opts.effort !== undefined) {
        if (opts.effort) this.meta.codexEffort = opts.effort;
        else delete this.meta.codexEffort;
      }
      this.callbacks.onMetaChanged();
      return;
    }
    if (this.engine === 'gemini') {
      // Gemini's model and effort are its own; Claude's choices wait for the chat to come back.
      if (opts.model === undefined && opts.effort === undefined) return;
      let modelChanged = false;
      let effortChanged = false;
      if (opts.model !== undefined) {
        modelChanged = true;
        if (opts.model && opts.model !== 'default') {
          const split = splitGeminiModelId(opts.model);
          this.meta.geminiModel = split.model;
          // An older client sending a combined `model-effort` id sets both at once.
          if (split.effort && opts.effort === undefined) {
            this.meta.geminiEffort = split.effort;
            effortChanged = true;
          } else if (opts.effort === undefined && this.meta.geminiEffort) {
            const known = this.callbacks.geminiModels?.().find((m) => m.value === split.model);
            if (known?.effortLevels && !known.effortLevels.includes(this.meta.geminiEffort)) {
              delete this.meta.geminiEffort;
              effortChanged = true;
            }
          }
        } else {
          delete this.meta.geminiModel;
        }
      }
      if (opts.effort !== undefined) {
        effortChanged = true;
        if (opts.effort) this.meta.geminiEffort = opts.effort;
        else delete this.meta.geminiEffort;
      }
      this.callbacks.onMetaChanged();
      try {
        if (modelChanged) await this.gemini?.setModel(this.meta.geminiModel);
        if (effortChanged || (modelChanged && this.meta.geminiEffort)) {
          await this.gemini?.setEffort(this.meta.geminiEffort);
        }
      } catch (err) {
        this.appendEvent({
          type: 'status',
          status: this.status,
          detail: `Could not switch the Gemini model/effort: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
      return;
    }
    if (opts.model !== undefined) this.meta.model = opts.model ?? undefined;
    if (opts.effort !== undefined) this.meta.effort = opts.effort ?? undefined;
    this.callbacks.onMetaChanged();
    // Apply live to a running query; launch options cover the next one.
    try {
      if (this.activeQuery) {
        if (opts.model !== undefined) {
          await this.activeQuery.setModel(modelToRun(opts.model));
        }
        if (opts.effort !== undefined) {
          await this.activeQuery.applyFlagSettings({ effortLevel: opts.effort ?? null });
        }
      }
    } catch (err) {
      this.appendEvent({
        type: 'status',
        status: this.status,
        detail: `Could not apply model/effort: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  resolvePermission(
    requestId: string,
    allow: boolean,
    message?: string,
    answers?: Record<string, string>,
  ): void {
    const pending = this.pendingPermissions.get(requestId);
    if (!pending) {
      if ([...this.asked.values()].some((ids) => ids.includes(requestId))) this.early.set(requestId, [allow, message, answers]);
      return;
    }
    this.pendingPermissions.delete(requestId);
    this.appendEvent({
      type: 'permission_resolved',
      requestId,
      allowed: allow,
      ...(answers ? { answers } : {}),
    });
    pending.settle(allow, message, answers);
    this.engineProcess?.changed();
  }

  /**
   * Put a question to the owner that did not come from the agent: the same
   * card, answered the same way. `raise: false` only listens again for one
   * already in the chat, after a server restart.
   */
  askOwner(
    requestId: string,
    questions: Extract<ChatEvent, { type: 'question_request' }>['questions'],
    settle: (allow: boolean, answers?: Record<string, string>) => void,
    raise = true,
    movable = false,
  ): void {
    this.pendingPermissions.set(requestId, { isQuestion: true, movable, settle: (allow, _message, answers) => settle(allow, answers) });
    if (raise) this.appendEvent({ type: 'question_request', requestId, questions });
  }

  /**
   * A question card an engine waits on: the answers, 'decline' when the person
   * dismissed it, 'cancel' when the turn stopped first (or `signal` fired).
   */
  private askForm(
    questions: Extract<ChatEvent, { type: 'question_request' }>['questions'],
    signal?: AbortSignal,
  ): Promise<Record<string, string> | 'decline' | 'cancel'> {
    return new Promise((resolve) => {
      const onAbort = (): void => this.resolvePermission(requestId, false, STOPPED);
      const requestId = this.raise(cardKey('form', questions), (id) => ({ type: 'question_request', requestId: id, questions }), {
        isQuestion: true,
        cancellable: true,
        settle: (allow, message, answers) => {
          signal?.removeEventListener('abort', onAbort);
          resolve(allow && answers ? answers : message === STOPPED ? 'cancel' : 'decline');
        },
      });
      if (signal?.aborted) onAbort();
      else signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  /**
   * An MCP server asks the person for something (`elicitation/create`), on
   * either engine: a form becomes a question card and its answers the form's
   * content; a page to open (url mode) is a one-tap card; a form with no fields
   * is a plain "may I?". Dismissed is declined; a turn that stops cancels it.
   */
  async elicit(
    request: { serverName: string; message: string; mode?: string; requestedSchema?: unknown; url?: string },
    signal?: AbortSignal,
  ): Promise<{ action: 'accept' | 'decline' | 'cancel'; content?: FormContent }> {
    const server = request.serverName || 'mcp';
    if (request.mode === 'url') {
      if (!request.url) return { action: 'decline' };
      const answer = await this.askForm([elicitationUrlQuestion(request.message, server, request.url)], signal);
      return typeof answer === 'string' ? { action: answer } : { action: 'accept' };
    }
    const form = elicitationForm(request.message, server, request.requestedSchema);
    if (!form) {
      const allow = await this.askToolPermission(`mcp__${server}`, { message: request.message });
      return allow ? { action: 'accept', content: {} } : { action: 'decline' };
    }
    const answer = await this.askForm(form.questions, signal);
    if (typeof answer === 'string') return { action: answer };
    const { content, missing } = elicitationContent(form, answer);
    if (missing.length) {
      this.appendEvent({
        type: 'status',
        status: this.status,
        detail: `${server}'s form was not sent: ${missing.join(', ')} ${missing.length === 1 ? 'needs' : 'need'} an answer of the right kind.`,
      });
      return { action: 'decline' };
    }
    return { action: 'accept', content };
  }

  /** The cards in this chat still waiting for the owner, in words. */
  get waitingOnOwner(): Array<{ requestId: string; text: string }> {
    if (this.pendingPermissions.size === 0) return [];
    return this.tail.flatMap(({ event }) => {
      if (event.type === 'permission_request' && this.pendingPermissions.has(event.requestId)) {
        return [{ requestId: event.requestId, text: `Allow ${event.toolName}?` }];
      }
      if (event.type === 'question_request' && this.pendingPermissions.has(event.requestId)) {
        return [{ requestId: event.requestId, text: event.questions.map((q) => q.question).join(' / ') }];
      }
      return [];
    });
  }

  /**
   * Full teardown; never rejects. Resolves once the SDK query has been asked to
   * close — the previous version dropped the activeQuery reference without
   * closing it, so on an upgrade kill cycle (SIGTERM, then an immediate
   * process.exit) the SDK's own `claude` child process was never told to stop
   * and could outlive the daemon that spawned it.
   */
  async dispose(): Promise<void> {
    this.clearStallWatchdog();
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    this.input?.close();
    this.input = null;
    const active = this.activeQuery;
    this.activeQuery = null;
    this.claudeProcess = null;
    const gemini = this.gemini;
    this.gemini = null;
    const codex = this.codex;
    this.codex = null;
    try {
      await Promise.all([active?.close(), gemini?.stop(), codex?.stop()]);
    } catch {
      // already closed/gone
    }
    this.clearToolTracking();
    if (this.logFd !== null) {
      try {
        fs.closeSync(this.logFd);
      } catch {
        // fd already invalid
      }
      this.logFd = null;
    }
  }

  /**
   * Ask the SDK for real plan usage.
   *
   * The live `rate_limit_event` push is the only source that reliably fires, but
   * `SDKRateLimitInfo.utilization` is optional and in practice absent — so the
   * status bar, which needs a percentage, had nothing to show and fell back to a
   * bare label. This control call is where `utilization` and `subscription_type`
   * actually live (documented as "Percentage of the window used, 0-100").
   *
   * Called through a structural check rather than the typed method, and every
   * failure is swallowed: the name says
   * `_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET`, so an SDK that
   * renames or drops it must degrade to "no utilization" — which is merely the
   * old behaviour — instead of breaking turns.
   */
  private async pollUsage(activeQuery: unknown): Promise<void> {
    const probe = activeQuery as {
      usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET?: () => Promise<unknown>;
    } | null;
    const fetchUsage = probe?.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET;
    if (typeof fetchUsage !== 'function') return;
    try {
      const usage = await fetchUsage.call(probe);
      if (usage && typeof usage === 'object') {
        this.callbacks.onUsage(usage as Record<string, unknown>);
      }
    } catch {
      // unstable API, or a session that ended mid-call — not worth surfacing
    }
  }

  private clearToolTracking(): void {
    if (this.agents.size > 0) {
      this.agents.clear();
      this.hasLevelSignal = false;
      this.publishAgents();
    } else {
      this.hasLevelSignal = false;
    }
    this.liveAgents.clear();
    this.boardCalls.clear();
    this.callbacks.onActivity?.(this.meta.id);
  }

  /**
   * Tear down the live Antigravity process only — the session stays alive so the
   * next turn spawns a fresh `agy acp` under the new Gemini account.
   */
  disposeGemini(): void {
    const g = this.gemini;
    this.gemini = null;
    void g?.stop();
  }

  /**
   * Tear down the live Codex app-server only -- the session stays alive so the
   * next turn starts a fresh one under the new Codex account (CODEX_HOME).
   */
  disposeCodex(): void {
    const c = this.codex;
    this.codex = null;
    if (!c) return;
    const stopping = c.stop().catch(() => {});
    this.codexStopping = stopping;
    void stopping.then(() => {
      if (this.codexStopping === stopping) this.codexStopping = null;
    });
  }

  /**
   * Tear down the live query only — unlike dispose(), the session (its
   * transcript, log file, meta) stays fully alive. Used when the active
   * account changes: the next sendMessage() spawns a fresh query under the
   * new account's env and resumes the same sdkSessionId.
   */
  disposeActiveQuery(): void {
    // The live-task signal is per-process and silent at startup, so a restarted
    // CLI must start from empty rather than inheriting a stale set.
    this.clearToolTracking();
    this.input?.close();
    this.input = null;
    try {
      this.activeQuery?.close();
    } catch {
      // already closed/gone
    }
    this.activeQuery = null;
    this.claudeProcess = null;
  }

  /** False when no turn could be started; the caller must not queue input. */
  private ensureQuery(joining?: EngineRef): boolean {
    if (this.activeQuery) return true;
    if (joining) {
      this.startQuery(this.account, claudeExecutable(), joining);
      return true;
    }
    // Say what is wrong before the SDK does. Its own failure here reads
    // "Native CLI binary for linux-x64 not found. Reinstall
    // @anthropic-ai/claude-agent-sdk without --omit=optional" — which is
    // meaningless to someone who just installed an extension, and is what
    // every macOS, Windows and ARM user saw as their very first turn.
    if (!claudeExecutable()) {
      this.appendEvent({ type: 'status', status: 'error', detail: NO_CLAUDE_MESSAGE });
      this.setStatus('idle');
      return false;
    }
    // null = default account, env stays untouched (SDK falls back to ~/.claude).
    const activeAccountDir = this.account;
    const activeConcreteDir = activeAccountDir ?? accountsStore.dirs.claudeDir;
    // Sync unconditionally, including when switching *back* to the default:
    // a session created while a named account was active has its SDK-side
    // transcript only under that account, so gating this on activeAccountDir
    // made the default direction fail to resume with the same
    // "No conversation found with session ID" error.
    ensureSdkTranscript(
      this.meta.sdkSessionId,
      this.meta.cwd,
      activeConcreteDir,
      accountsStore.allConcreteDirs(),
    );
    // Only resume against a transcript that is actually there. Passing an
    // sdkSessionId the SDK can't find fails every single turn with "No
    // conversation found with session ID" and leaves the user no way out — the
    // session is bricked for good. Starting a fresh SDK session loses the
    // model's context, but keeps the session usable, and the daemon's own
    // transcript still renders the full history in the panel. Say so rather
    // than dropping the context silently.
    const resumable =
      !!this.meta.sdkSessionId &&
      sdkTranscriptExists(this.meta.sdkSessionId, this.meta.cwd, activeConcreteDir);
    if (this.meta.sdkSessionId && !resumable) {
      // appendEvent, not setStatus: this renders the ⚠︎ notice in the thread
      // without marking the session errored — it is about to work fine.
      this.appendEvent({
        type: 'status',
        status: 'error',
        detail:
          `Previous conversation context could not be found (session ${this.meta.sdkSessionId}) — ` +
          'continuing as a new Claude session. The transcript above is preserved.',
      });
      this.meta.sdkSessionId = undefined;
      this.lostContext.add('claude');
      this.callbacks.onMetaChanged();
    }
    this.startQuery(activeAccountDir, claudeExecutable());
    return true;
  }

  private startQuery(activeAccountDir: string | null, claudeBin: string | null | undefined, joining?: EngineRef): void {
    this.input = new InputQueue();
    this.messagesIn = 0;
    this.claudeProcess = null;
    const { startEngine, joinEngine } = this.callbacks;
    /** Claude Code in the keeper, where it goes on without this daemon; the SDK's own way of starting it where there is none. */
    const spawnClaudeCodeProcess = (o: SpawnOptions): SpawnedProcess => {
      const opts: EngineProcessOptions = { claude: true, again: askedAgain };
      const process = joining
        ? joinEngine!(joining, opts)
        : startEngine!({ session: this.meta.id, engine: 'claude', command: o.command, args: o.args, cwd: o.cwd ?? this.workingDirectory(), env: o.env as NodeJS.ProcessEnv }, opts);
      process.snapshot = () => this.freeze();
      if (!joining) this.adopted = false;
      o.signal.addEventListener('abort', () => process.kill('SIGTERM'), { once: true });
      this.claudeProcess = process;
      return process as unknown as SpawnedProcess;
    };
    const q = query({
      // The SDK accepts an AsyncIterable of user messages for multi-turn
      // streaming input; the session stays alive between turns.
      prompt: this.input as AsyncIterable<never>,
      options: {
        cwd: this.workingDirectory(),
        ...resumeOptions(this.meta),
        includePartialMessages: true,
        // Readable thinking: by default Claude sends only a signature, and a
        // long think showed as nothing but "Working..." for minutes. This asks
        // for the summary Claude gives of it; it changes what is shown, not
        // whether or how much the model thinks.
        extraArgs: { 'thinking-display': 'summarized' },
        permissionMode: this.meta.permissionMode ?? 'default',
        model: modelToRun(this.meta.model),
        ...(this.meta.effort ? { effort: this.meta.effort } : {}),
        // Launch with the bypass *capability* so the mode can be toggled
        // mid-session; actual behavior is still governed by permissionMode.
        allowDangerouslySkipPermissions: true,
        canUseTool: this.canUseTool,
        // An MCP server's form is put to the person, as on Codex; without this the SDK declines it.
        onElicitation: (request, { signal }) => this.elicit(request, signal),
        ...this.callbacks.boardOptions?.(this.meta.id),
        // Point the SDK at the binary we resolved. Without this it looks only
        // for the platform package bundled beside it, so a macOS, Windows or
        // ARM user — who gets the packaged platform's binary, or none — fails
        // with a message about optional dependencies even when they have
        // Claude Code installed and working.
        ...(claudeBin ? { pathToClaudeCodeExecutable: claudeBin } : {}),
        ...(joining || startEngine ? { spawnClaudeCodeProcess } : {}),
        // Don't replace the whole env — CLAUDE_CONFIG_DIR is the only thing
        // that changes between accounts.
        // "default" must mean ~/.claude. A CLAUDE_CONFIG_DIR exported in the
        // user's shell is inherited here, so leaving env untouched made the
        // default account quietly use someone else's credentials while the menu
        // still called it "default". It now has its own row in the account list
        // (see scanAccounts); selecting "default" gets the default.
        env: {
          ...process.env,
          CLAUDE_CONFIG_DIR: activeAccountDir ?? accountsStore.dirs.claudeDir,
          // Stamps this session onto the CLI and everything it spawns, so a
          // worktree can be traced back to the conversation working in it.
          // Without it the panel could only ask "is anyone in this worktree",
          // and every session in a repository saw every other session's.
          CLAUDE_PERSIST_SESSION: this.meta.id,
        },
      },
    });
    this.activeQuery = q;
    void q
      .initializationResult()
      .then((init) => {
        if (Array.isArray(init.models)) this.callbacks.onModels(init.models);
        // Populate usage as soon as the session is up, so the status bar has a
        // percentage before the first turn rather than only after one.
        void this.pollUsage(q);
      })
      .catch(() => undefined);
    void this.consume(q);
  }

  private canUseTool = async (
    toolName: string,
    input: Record<string, unknown>,
  ): Promise<{ behavior: 'allow'; updatedInput: Record<string, unknown> } | { behavior: 'deny'; message: string }> => {
    // AskUserQuestion: render as a real question card; the answer flows back
    // through updatedInput.answers per the tool's contract.
    if (toolName === 'AskUserQuestion' && Array.isArray(input?.questions)) {
      return new Promise((resolve) => {
        this.raise(cardKey(toolName, input), (requestId) => ({ type: 'question_request', requestId, questions: input.questions as never }), {
          isQuestion: true,
          settle: (allow, message, answers) => {
            if (allow && answers) {
              resolve({ behavior: 'allow', updatedInput: { ...input, answers } });
            } else {
              resolve({ behavior: 'deny', message: message ?? 'User dismissed the question.' });
            }
          },
        });
      });
    }

    if (this.meta.autoApprove) {
      // Allowed without asking, but never silently: the chat says what went through.
      const what = autoApprovedLine(toolName, input);
      this.appendEvent({ type: 'status', status: this.status, detail: `Super bypass allowed: ${what}` });
      return { behavior: 'allow', updatedInput: input };
    }

    return new Promise((resolve) => {
      this.raise(cardKey(toolName, input), (requestId) => ({ type: 'permission_request', requestId, toolName, input }), {
        isQuestion: false,
        settle: (allow, message) => {
          if (allow) resolve({ behavior: 'allow', updatedInput: input });
          else resolve({ behavior: 'deny', message: message ?? 'User denied this tool use.' });
        },
      });
    });
  };

  private async consume(q: AsyncIterable<unknown>): Promise<void> {
    try {
      for await (const raw of q) {
        // A disposed query keeps draining after it is replaced, and its trailing
        // messages must not be applied to a session a newer query now owns. The
        // guards below cover the end of the loop; without this one the messages
        // *inside* it still landed — an account switch left the old query to
        // emit a final empty `result`, which set the session idle three seconds
        // after the resumed turn had started. The work was running; the panel
        // said it wasn't.
        if (this.activeQuery !== q) return;
        this.handleSdkMessage(raw as Record<string, unknown>);
        this.claudeProcess?.handledMessage((raw as { uuid?: unknown }).uuid);
      }
      // Only speak for the *current* query. A query disposed by a retry finishes
      // its loop afterwards, and setting idle here overwrote the running status
      // the retry had just set — so a resumed turn showed as idle in the sidebar.
      if (this.activeQuery === q) this.setStatus('idle');
    } catch (err) {
      if (this.activeQuery === q) {
        const message = err instanceof Error ? err.message : String(err);
        // An overload can arrive either way -- as a result the turn ends on, or
        // thrown out of the iteration. Both leave the work unfinished, so both
        // park it; catching only the first would leave half the cases dead.
        if (isOverloadNotice(message)) {
          this.status = 'error';
          this.parkForLimit(message, { overloaded: true });
        } else if (isLaunchFailure(message)) {
          // The binary would not start. The turn was lost before the model saw
          // it, so nothing has been half-done and asking again costs nothing.
          this.status = 'error';
          this.parkForLimit(message, { launchFailed: true });
        } else {
          this.setStatus('error', friendlyError(message));
        }
      }
    } finally {
      // Same reasoning as above, and this one is worse: clearing
      // unconditionally would drop the reference to the *replacement* query a
      // retry had already installed, leaving the session unable to send.
      if (this.activeQuery === q) {
        this.activeQuery = null;
        this.claudeProcess = null;
        this.input = null;
      }
    }
  }

  /**
   * A directory the binary can actually be started in.
   *
   * A session imported from another machine carries that machine's path -- one
   * arrived here as `/Users/jaga/temp/test-website` on a Linux container -- and
   * spawning into a directory that is not there fails every single turn. The
   * SDK reports that as the binary not matching the host's libc, because it
   * checks whether the *binary* exists and never looks at the cwd, so the one
   * session that could not run was explained by a musl loader it does not use.
   *
   * Falling back to home rather than refusing: the conversation is still worth
   * continuing, and it is only the files that are missing.
   */
  private workingDirectory(): string {
    if (this.cwdChecked) return this.effectiveCwd;
    this.cwdChecked = true;
    this.effectiveCwd = this.meta.cwd;
    try {
      if (fs.statSync(this.meta.cwd).isDirectory()) return this.effectiveCwd;
    } catch {
      // Not there, or not a directory.
    }
    this.effectiveCwd = os.homedir();
    this.callbacks.log(
      `session ${this.meta.id} cwd ${this.meta.cwd} does not exist; running in ${this.effectiveCwd}`,
    );
    this.appendEvent({
      type: 'status',
      status: this.status,
      detail:
        `This session's folder ${this.meta.cwd} is not on this machine — it was imported from ` +
        `somewhere else. Running in ${this.effectiveCwd} instead, so the conversation continues, ` +
        `but its files are not here.`,
    });
    return this.effectiveCwd;
  }

  /** Who is at work, for a client that just attached: it missed what was said before, or heard of agents that have ended since. */
  sayAgents(): void {
    this.lastAgentSignature = null;
    this.publishAgents();
  }

  /** Publish the working set, but only when it actually changed. */
  private publishAgents(): void {
    const live = activeAgents(this.agents, Date.now());
    const signature = live.map((a) => a.id).join(',');
    if (signature === this.lastAgentSignature) return;
    this.lastAgentSignature = signature;
    this.callbacks.onAgents(
      this.meta.id,
      live.map((a) => ({
        id: a.id,
        description: a.description,
        ...(a.taskId ? { taskId: a.taskId } : {}),
        ...(a.kind ? { kind: a.kind } : {}),
      })),
    );
  }

  /**
   * Note that a subagent produced something.
   *
   * Also covers agents this session never saw dispatched — a resumed turn can
   * stream output from one launched before the daemon restarted.
   */
  /**
   * Dispatch descriptions by Agent tool_use id, for the badge on every message
   * a subagent writes.
   *
   * Separate from `agents` on purpose: once the CLI sends level signals that
   * map is replaced wholesale and keyed by SDK task id, while subagent messages
   * are stamped with the tool_use id — the two never join. The dispatch is the
   * only place the description appears, and it always precedes the subagent's
   * own output, so recording it here is enough.
   */
  private agentNames = new Map<string, string>();
  /** Each agent's newest events, by the call that started it: what a phone shows when the agent is opened. */
  private readonly agentEvents = new Map<string, PersistedEvent[]>();
  private mainTool: string | undefined;
  private turnAt = Date.now();
  /** The agent whose message is being read now, if any. */
  private sdkParent: string | undefined;

  /** Bounded: a long session dispatches hundreds of agents. Oldest first out. */
  private rememberAgentName(id: string, description: string): void {
    this.agentNames.delete(id); // re-insert so a live agent is not the oldest
    this.agentNames.set(id, description);
    while (this.agentNames.size > 256) {
      const oldest = this.agentNames.keys().next();
      if (oldest.done) break;
      this.agentNames.delete(oldest.value);
    }
  }

  /** The badge for a message, or undefined when the main thread wrote it. */
  private agentTagFor(parent: unknown): string | undefined {
    if (typeof parent !== 'string' || !parent) return undefined;
    return agentTag(this.agentNames.get(parent) ?? this.agents.get(parent)?.description, parent);
  }

  private noteAgentActivity(id: string, description?: string): void {
    const existing = this.agents.get(id);
    if (existing) {
      existing.lastActivityAt = Date.now();
      if (description) existing.description = description;
    } else {
      this.agents.set(id, {
        id,
        description: description ?? 'subagent',
        lastActivityAt: Date.now(),
      });
    }
    this.publishAgents();
    // Expiry has to be driven by a timer: silence produces no message to react to.
    if (!this.agentTimer) {
      this.agentTimer = setInterval(() => {
        // Level-signal entries end when the CLI says so, not by going quiet.
        if (this.hasLevelSignal) return;
        if (pruneAgents(this.agents, Date.now())) this.publishAgents();
        if (this.agents.size === 0 && this.agentTimer) {
          clearInterval(this.agentTimer);
          this.agentTimer = null;
        }
      }, 5_000);
      this.agentTimer.unref();
    }
  }

  private handleSdkMessage(msg: Record<string, unknown>): void {
    // Subagent output is stamped with the Agent call that launched it, which is
    // the only live signal available — the dispatch itself resolves instantly.
    const orders = this.liveAgents.ordersGiven;
    this.liveAgents.note(msg);
    if (this.liveAgents.ordersGiven !== orders) this.callbacks.onActivity?.(this.meta.id);
    if (msg.type === 'system' && msg.subtype === 'task_started' && typeof msg.task_id === 'string' && typeof msg.description === 'string') {
      // A helper's helper is not called from this thread, so its call was never
      // seen: without this it is "subagent x7Qz" in the chat, not its name.
      const call = this.liveAgents.callOf(msg.task_id);
      if (call) this.rememberAgentName(call, msg.description);
    }
    const tasks = tasksFromLevelSignal(msg);
    if (tasks) {
      // REPLACE semantics: swap the set rather than pairing start/stop edges,
      // so a missed edge cannot leave a task showing as running forever.
      this.hasLevelSignal = true;
      this.agents = new Map(tasks.map((t) => [t.id, t]));
      this.lastAgentSignature = null;
      this.publishAgents();
    }
    // Agents only come and go with these; everything else is steps and words.
    if (msg.type === 'result' || (msg.type === 'system' && String(msg.subtype).includes('task'))) {
      this.callbacks.onActivity?.(this.meta.id);
    }
    const parent = msg.parent_tool_use_id;
    if (!this.hasLevelSignal && typeof parent === 'string' && parent) {
      this.noteAgentActivity(parent);
    }
    // Everything below this message came from a subagent, so every event it
    // produces is badged with which one — several of them write into this one
    // transcript at once, interleaved.
    const agent = this.agentTagFor(parent);
    this.sdkParent = typeof parent === 'string' && parent ? parent : undefined;
    this.lastSdkActivityAt = Date.now();
    this.lastTurnActivityAt = this.lastSdkActivityAt;
    // The model is talking, so a turn is under way, whatever the status says.
    // Two ways that happens with no message from us to set "running": a
    // resumed CLI answers its first message with an empty result (228 ms, no
    // summary) and only then does the real work, and the CLI starts a turn of
    // its own when a background task finishes. Both left a working chat shown
    // as idle in the sidebar and on the phone, with no stall watchdog behind it.
    if (msg.type === 'assistant' && !parent && this.status === 'idle') {
      this.setStatus('running');
      this.armStallWatchdog();
    }
    switch (msg.type) {
      case 'system': {
        if (msg.subtype === 'init') {
          if (typeof msg.session_id === 'string' && this.meta.sdkSessionId !== msg.session_id) {
            this.meta.sdkSessionId = msg.session_id;
            // A fork has its own conversation now: from here on it resumes that.
            if (this.meta.forkPending) delete this.meta.forkPending;
            this.callbacks.onMetaChanged();
          }
          // The one place anything says which model is actually answering. It
          // was read for its session id alone and the rest discarded, so the
          // panel had only the stored preference to show -- and showed it as
          // fact, on sessions that were running something else entirely.
          if (typeof msg.model === 'string' && this.meta.activeModel !== msg.model) {
            this.meta.activeModel = msg.model;
            this.callbacks.onMetaChanged();
          }
        }
        break;
      }
      case 'assistant': {
        const message = msg.message as
          | { content?: Array<Record<string, unknown>>; usage?: Record<string, unknown> }
          | undefined;
        // Subagent (Agent tool) messages carry parent_tool_use_id and report
        // the SUBAGENT's context, not this conversation's — counting them would
        // make the context ring show someone else's window.
        if (message?.usage && msg.parent_tool_use_id == null) {
          this.lastCallUsage = message.usage;
        }
        if (message?.usage) {
          const id = (message as { id?: unknown }).id;
          this.callbacks.onTokens?.(this.meta.id, message.usage, typeof id === 'string' ? id : undefined);
        }
        for (const block of message?.content ?? []) {
          if (block.type === 'thinking' && typeof block.thinking === 'string' && block.thinking.trim()) {
            this.appendEvent({ type: 'thinking', text: block.thinking.trim(), ...(agent ? { agent } : {}) });
          } else if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
            this.appendEvent({ type: 'assistant_text', text: block.text, ...(agent ? { agent } : {}) });
          } else if (block.type === 'tool_use') {
            const toolName = String(block.name ?? 'tool');
            const toolUseId = typeof block.id === 'string' ? block.id : undefined;
            // An Agent dispatch is the only place its description appears; the
            // subagent's own messages carry just the parent id.
            if (toolUseId && (toolName === 'Agent' || toolName === 'Task')) {
              const description = agentDescription(block.input);
              this.noteAgentActivity(toolUseId, description);
              this.rememberAgentName(toolUseId, description);
            }
            if (!agent) this.mainTool = toolName;
            // The board is where this shows; in the chat it would be noise.
            if (isBoardToolName(toolName)) {
              if (toolUseId) this.boardCalls.add(toolUseId);
              continue;
            }
            this.appendEvent({
              type: 'tool_use',
              toolUseId,
              toolName,
              input: block.input,
              ...(agent ? { agent } : {}),
            });
          }
        }
        break;
      }
      case 'user': {
        // Tool results come back as user-role messages.
        const message = msg.message as { content?: unknown } | undefined;
        const content = message?.content;
        if (Array.isArray(content)) {
          for (const block of content as Array<Record<string, unknown>>) {
            if (block.type === 'tool_result') {
              if (typeof block.tool_use_id === 'string' && this.boardCalls.delete(block.tool_use_id)) continue;
              this.appendEvent({
                type: 'tool_result',
                toolUseId: typeof block.tool_use_id === 'string' ? block.tool_use_id : undefined,
                summary: summarize(block.content, 1500),
                isError: block.is_error === true,
                ...(agent ? { agent } : {}),
              });
            }
          }
        }
        break;
      }
      case 'stream_event': {
        const event = msg.event as Record<string, unknown> | undefined;
        if (event?.type === 'content_block_delta') {
          const delta = event.delta as Record<string, unknown> | undefined;
          // Only the main thread streams. There is one preview line, and with
          // several subagents writing at once their deltas arrive interleaved
          // — the preview became a shuffle of two or three answers. A
          // subagent's text still lands, badged, as assistant_text when its
          // block completes.
          if (delta?.type === 'text_delta' && typeof delta.text === 'string' && !agent) {
            this.callbacks.onDelta(this.meta.id, delta.text);
          } else if (delta?.type === 'thinking_delta' && typeof delta.thinking === 'string' && delta.thinking && !agent) {
            this.callbacks.onThinkingDelta?.(this.meta.id, delta.thinking);
          }
        }
        break;
      }
      case 'result': {
        // Refresh usage after every turn: a turn is the only thing that moves
        // utilization, so this is exactly as often as it can change (plus the
        // window reset, which the live push reports on its own).
        void this.pollUsage(this.activeQuery);
        this.dropAsked();
        const summaryText =
          typeof msg.result === 'string' ? msg.result : `Turn finished (${String(msg.subtype ?? 'done')})`;
        const usage = msg.usage as Record<string, unknown> | undefined;
        const num = (v: unknown): number => (typeof v === 'number' ? v : 0);
        // Context size must come from the FINAL assistant call's usage:
        // result.usage sums across every API call in the turn, so cached
        // prompt tokens get re-counted per tool-use step and wildly
        // overestimate context on long turns.
        const ctxUsage = this.lastCallUsage ?? usage;
        const contextTokens = ctxUsage
          ? num(ctxUsage.input_tokens) +
            num(ctxUsage.cache_read_input_tokens) +
            num(ctxUsage.cache_creation_input_tokens) +
            num(ctxUsage.output_tokens)
          : undefined;
        // This turn's own consumption: fresh (non-cache-read) input + output.
        const turnTokens = usage
          ? num(usage.input_tokens) +
            num(usage.cache_creation_input_tokens) +
            num(usage.output_tokens)
          : undefined;
        let contextWindow: number | undefined;
        const modelUsage = msg.modelUsage as Record<string, { contextWindow?: unknown }> | undefined;
        for (const entry of Object.values(modelUsage ?? {})) {
          if (typeof entry.contextWindow === 'number') {
            contextWindow = Math.max(contextWindow ?? 0, entry.contextWindow);
          }
        }
        this.appendEvent({
          type: 'result',
          summary: summarize(summaryText, 400),
          costUsd: typeof msg.total_cost_usd === 'number' ? msg.total_cost_usd : undefined,
          durationMs: typeof msg.duration_ms === 'number' ? msg.duration_ms : undefined,
          ...(contextTokens ? { contextTokens } : {}),
          ...(contextWindow ? { contextWindow } : {}),
          ...(turnTokens ? { turnTokens } : {}),
        });
        this.meta.turns = (this.meta.turns ?? 0) + 1;
        if (this.engine === 'claude') this.markSeen('claude', this.totalCount);
        void this.maybeRetitle();
        // A plan limit comes back as an ordinary result, so decide here whether
        // this turn actually finished or was refused.
        // Only an errored turn can be a rate-limit rejection. `subtype` is
        // 'success' on a normal answer; anything else, or is_error, means the
        // turn did not complete.
        // A turn refused for setup reasons — no login, no Claude Code — comes
        // back as an ordinary errored result, so it rendered as a plain turn
        // summary reading "Invalid API key · Please run /login": no error
        // styling, and advice for a terminal this extension exists to avoid.
        // It is the first thing a new user sees, so it says what to do instead.
        let rotatedForAuth = false;
        if (msg.is_error === true && isSetupFailure(summaryText)) {
          const failing = accountsStore.list().find((a) => a.configDir === this.account)?.name ?? null;
          // A dead login is not a quota: there is nothing to wait for, and
          // another account may work right now. Move on rather than making the
          // user notice, and only ask for a sign-in when nowhere is left.
          const moved = needsSignIn(summaryText) ? this.callbacks.onAuthFailure(this.meta.id) : null;
          if (moved?.switchedTo) {
            rotatedForAuth = true;
            this.appendEvent({
              type: 'status',
              status: 'error',
              detail:
                `The login for "${failing ?? 'that account'}" has expired. Switched to ` +
                `"${moved.switchedTo}" and continuing — you don't need to come back.`,
            });
            this.consecutiveRetries += 1;
            this.pending = { text: '', retryAt: moved.retryAt, attempts: this.consecutiveRetries };
            this.persistPending();
            this.scheduleRetry();
          } else {
            this.appendEvent({
              type: 'status',
              status: 'error',
              detail: friendlyError(summaryText),
              // The account that just refused is the one to sign in to again,
              // and the panel knows enough to offer that as a button rather
              // than as an instruction about the Command Palette.
              ...(needsSignIn(summaryText)
                ? { action: 'signin' as const, account: failing }
                : {}),
            });
          }
        }
        const textLooksLimited = isLimitNotice(summaryText);
        // Corroborate against measured usage before parking. Prose and the
        // result's own error flags have both produced false positives; the
        // windows are data.
        const corroborated = textLooksLimited && windowsLookLimited(this.callbacks.rateLimitWindows(this.meta.id));
        if (textLooksLimited && !corroborated) {
          // Record enough to diagnose the flags, since they are demonstrably
          // not reliable and this is the only place their values are visible.
          this.callbacks.log(
            `session ${this.meta.id} looked rate limited but no window agrees ` +
              `(is_error=${String(msg.is_error)} subtype=${String(msg.subtype)}) — treating as a normal turn`,
          );
        }
        if (corroborated) {
          this.status = 'error';
          this.parkForLimit(summaryText);
        } else if (isOverloadNotice(summaryText)) {
          // Same shape as a limit -- the turn ends with a refusal instead of an
          // answer, no exception thrown -- so it parks the same way. It needs no
          // corroboration from the usage windows: unlike a limit, an overload
          // makes no claim about this account that could be checked, and the
          // length rule is what keeps a reply about a 529 from landing here.
          this.status = 'error';
          this.parkForLimit(summaryText, { overloaded: true });
        } else {
          // A real answer: the retry budget starts over.
          //
          // Except when this result *is* the failure that just parked a retry:
          // an expired login comes back as an errored result, and clearing the
          // retry it queued would strand the turn on the account it moved to.
          if (!rotatedForAuth) this.consecutiveRetries = 0;
          // Whatever was parked has now been superseded.
          if (this.pending && !rotatedForAuth) {
            this.pending = null;
            this.clearPersistedPending();
            if (this.retryTimer) {
              clearTimeout(this.retryTimer);
              this.retryTimer = null;
            }
          }
          this.setStatus('idle');
        }
        break;
      }
      case 'rate_limit_event': {
        // Plan rate-limit windows are NOT part of SDKControlInitializeResponse
        // (what q.initializationResult() returns, above) — that type only
        // carries commands/agents/models/output_style/account/fast_mode.
        // subscription_type/rate_limits_available/rate_limits live on
        // SDKControlGetUsageResponse, returned by the separate, explicitly
        // experimental usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET()
        // control call — not called here. This live push (SDKRateLimitEvent,
        // part of the same SDKMessage union already flowing through this
        // switch) is the only rate-limit source this daemon has verified
        // actually fires, so it is the only one wired up.
        const info = msg.rate_limit_info as Record<string, unknown> | undefined;
        if (info) this.callbacks.onRateLimit(info, this.meta.id);
        break;
      }
      default:
        break;
    }
  }
}
