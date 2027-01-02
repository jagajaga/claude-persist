// Wire protocol between the claude-persist daemon and its clients (the VS Code
// extension). Transport: newline-delimited JSON over a unix domain socket at
// ~/.claude-persist/daemon.sock.
//
// The daemon owns the Claude sessions; clients are disposable. A client that
// reconnects sends `attach` with the last seq it has seen and receives a
// replay of everything it missed, then live pushes.

export const PROTOCOL_VERSION = 33;

/**
 * Reply to `hello`. `entry` is the module path the daemon was launched from;
 * clients check that it still exists on disk, because the protocol number
 * alone can't detect a daemon whose extension directory has been deleted out
 * from under it by an upgrade that didn't change the protocol.
 */
export interface HelloResult {
  protocolVersion: number;
  pid: number;
  entry: string;
  /**
   * The extension build this daemon was launched by, when it was told.
   *
   * Without it a daemon is replaced only when the protocol changes or its entry
   * file is deleted -- and old extension directories are never pruned, so a
   * daemon kept serving from a build six releases old while every fix shipped
   * since sat unused on disk.
   */
  version?: string | null;
  /** It can hand its clients and chats over to a newer daemon without a restart (see handover.ts): the version of how. */
  handover?: number;
}

export type SessionStatus = 'idle' | 'running' | 'error';

/** Mirrors the Agent SDK's PermissionMode (the UI exposes default/bypass). */
export type PermissionMode = 'default' | 'acceptEdits' | 'bypassPermissions' | 'plan';

/** Reasoning effort ("how smart"), mirrors the Agent SDK's EffortLevel. */
export type EffortLevel = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export interface TalkMessage {
  /** Its event's number in the chat. */
  seq: number;
  at: number;
  text: string;
}

/** What the main agent said last in a turn: not what it said along the way, and never a subagent's. */
export interface TalkReply extends TalkMessage {
  /** The owner's messages it came after; empty when the agent spoke up by itself. */
  prompts: TalkMessage[];
}

export interface ChatActivity {
  /** The main agent is in a turn. */
  running: boolean;
  /** Subagents at work, whether or not the main agent is. */
  agents: number;
  /** Commands and watchers running in the background. */
  background: number;
  /** Agents at work on each board task, by task id. */
  byTask?: Record<string, number>;
  /**
   * What is really running on each board task, by task id; a task not in it
   * has nothing. Absent from servers that only counted agents.
   */
  work?: Record<string, TaskWork>;
}

/** What is running on one task, from Claude's own reports and not from what the board says. */
export interface TaskWork {
  agents: number;
  /** The main agent's own background commands. */
  commands: number;
  /** The main agent itself is in a turn on it. */
  main: boolean;
  /** How many of them are on each stage, by stage name, where that is known. */
  stages: Record<string, number>;
}

/** What one agent has done, oldest first: its own events, nothing of the main agent's. */
export interface AgentLog {
  events: PersistedEvent[];
  /** It has stopped working. */
  done: boolean;
  /** Older events of it are no longer kept. */
  hasEarlier: boolean;
}

export interface TalkState {
  replies: TalkReply[];
  /** The owner's messages with no reply yet. */
  asked: TalkMessage[];
  activity: ChatActivity;
}

/**
 * What runs a chat's turns. 'claude' is the Agent SDK; 'gemini' is Google's
 * Antigravity CLI (`agy acp`), signed in with a Google account; 'codex' is
 * OpenAI's Codex (`codex app-server`), signed in with a ChatGPT subscription. A chat can
 * move between them; each keeps its own native session, and the one taking
 * over is told what happened while it was away.
 */
export type Engine = 'claude' | 'gemini' | 'codex';

/** One Gemini model as Antigravity lists it, grouped by base model. */
export interface EngineModel {
  value: string;
  displayName: string;
  /**
   * Supported thinking levels (`low`, `medium`, `high`, `xhigh`, `max`).
   * Empty means the model manages thinking itself (e.g. Orchestrator) and has
   * no effort choice; absent means an older server sent flat model+effort rows.
   */
  effortLevels?: EffortLevel[];
}

/** One line of `agy usage`: a quota and how much of it is left. */
export interface GeminiQuota {
  /** "Gemini Models", "Claude and GPT models". */
  group: string;
  /** "Weekly Limit", "Five Hour Limit". */
  window: string;
  /** Percent left, 0-100. */
  remaining: number;
  /** When it resets (epoch ms), when Antigravity says. */
  resetsAt: number | null;
}

/** Antigravity's state on this server. */
export interface GeminiStatus {
  /** The `agy` binary was found. */
  installed: boolean;
  /** Signed in with a Google account. */
  signedIn: boolean;
  /** The account's email, when signed in. */
  email?: string | null;
  quotas: GeminiQuota[];
  /** When `quotas` was read (epoch ms). */
  at: number | null;
}

/**
 * A Google/Antigravity config directory the daemon can pass via `--gemini-dir`.
 * `configDir: null` is the default account (`~/.gemini`); named ones live under
 * `~/.gemini-accounts/<name>`.
 */
export interface GeminiAccountInfo {
  name: string;
  configDir: string | null;
  active: boolean;
  signedIn: boolean;
  loginExpired?: boolean;
  email?: string;
  lastUsage?: { quotas: GeminiQuota[]; at: number } | null;
}

/** One Codex usage window, as `account/rateLimits/read` reports it. */
export interface CodexLimit {
  /** 'five_hour', 'weekly', or `minutes_<n>` for any other window length. */
  window: string;
  /** "5 hour limit", "Weekly limit". */
  label: string;
  /** Percent used, 0-100. */
  usedPercent: number;
  /** When it resets (epoch ms), when Codex says. */
  resetsAt: number | null;
}

/** Codex on this server. */
export interface CodexStatus {
  /** The `codex` binary was found (or installed by the server). */
  installed: boolean;
  /** Signed in with a ChatGPT account. */
  signedIn: boolean;
  email?: string | null;
  /** ChatGPT plan: "plus", "pro", "team", ... */
  plan?: string | null;
  limits: CodexLimit[];
  /** When `limits` was read (epoch ms). */
  at: number | null;
}

/**
 * A Codex home (CODEX_HOME). `configDir: null` is the default account
 * (`~/.codex`); named ones live under `~/.codex-accounts/<name>`.
 */
export interface CodexAccountInfo {
  name: string;
  configDir: string | null;
  active: boolean;
  signedIn: boolean;
  loginExpired?: boolean;
  email?: string;
  plan?: string;
  lastUsage?: { limits: CodexLimit[]; at: number } | null;
  /** Stop using this account at 100 minus this % used (0 = off), like Claude accounts. */
  reservePercent?: number;
}

/** A Codex sign-in in progress: open `url`, enter `userCode`; done when a codexAccounts push shows it signed in. */
export interface CodexLogin {
  loginId: string;
  url: string;
  userCode: string;
}

export interface SessionInfo {
  /** What runs this chat's turns; absent means 'claude' (an older server). */
  engine?: Engine;
  /** The account this chat runs on, by name. */
  account?: string;
  /** Its config dir; null for the default ~/.claude. */
  accountDir?: string | null;
  /** The Gemini account this chat runs on, by name. */
  geminiAccount?: string;
  /** Its config dir; null for the default ~/.gemini. */
  geminiAccountDir?: string | null;
  /** The Codex account this chat runs on, by name. */
  codexAccount?: string;
  /** Its CODEX_HOME; null for the default ~/.codex. */
  codexAccountDir?: string | null;
  /**
   * Working, whatever `status` says: a turn in flight, live subagents, or the
   * SDK still producing. A session that dispatched async subagents reports
   * `idle` while they run, so `status` alone cannot answer "is it safe to
   * restart the daemon".
   */
  busy?: boolean;
  /**
   * Images this conversation has accumulated.
   *
   * Past twenty, the API applies a stricter per-image dimension limit to every
   * image in the request -- including ones resent from earlier turns -- and
   * rejects the ones that exceed it. The panel shrinks new uploads only once
   * that threshold is in reach, so a conversation with a handful of screenshots
   * keeps them at full resolution.
   */
  imageCount?: number;
  id: string;
  title: string;
  cwd: string;
  status: SessionStatus;
  permissionMode: PermissionMode;
  /**
   * Super bypass: on top of bypassPermissions, every permission a chat still
   * asks for (a settings hook returning "ask", say) is allowed by the server
   * itself. Questions Claude asks still wait for you.
   */
  autoApprove?: boolean;
  /**
   * Model alias/id override; undefined = account default. On a Gemini chat
   * this is its Gemini base model (undefined = Antigravity's default) and
   * `effort` is its Gemini thinking level: each engine keeps its own choices,
   * and setSessionOptions updates the engine the chat is currently on.
   */
  model?: string;
  /**
   * The model the SDK reports this session is running, which is not always the
   * one asked for.
   *
   * Every session resumes -- the daemon passes the SDK session id -- and a
   * resumed conversation with no model chosen continues on the model recorded
   * in its own transcript, not the account default. The panel, having only the
   * stored preference, showed the empty one as "default": a tab reading
   * "default" while every reply came from claude-opus-5. The SDK states the
   * truth in its init message; this carries it.
   */
  activeModel?: string;
  /** Reasoning effort override; undefined = default. */
  effort?: EffortLevel;
  createdAt: number;
  lastActivityAt: number;
  eventCount: number;
  /**
   * Epoch ms when a turn parked by a plan rate limit will be resent
   * automatically. Absent when nothing is queued.
   */
  retryAt?: number;
}

/** Something the user attaches to a message via the composer's + button. */
export type Attachment =
  /**
   * `data` is what the model sees. `path` is where the extension saved a copy,
   * so the transcript can still show a preview after a reload — the base64 is
   * never persisted (it would bloat every replay) and the original file may be
   * moved or deleted.
   */
  /**
   * `data` may be left out when `path` names an upload already on this
   * machine (see uploadChunk): the daemon reads it from there.
   */
  | { kind: 'image'; name: string; mediaType: string; data: string; path?: string }
  | { kind: 'file'; path: string };

/** An attachment as persisted in the transcript: no bytes, just a reference. */
export interface AttachmentRef {
  kind: 'image' | 'file';
  label: string;
  /** Absolute path on the daemon host, rewritten to a webview URI before render. */
  path?: string;
  mediaType?: string;
}

/** A single chat-visible event. Persisted events replay after reconnect. */
export type ChatEvent =
  /**
   * `clientMessageId` is the sender's own id for this message. A phone on a bad
   * network cannot know whether a send it never heard back about arrived, so
   * it sends again; the id, kept here in the transcript, is how the daemon
   * recognises the second copy -- even after it has restarted in between.
   */
  | { type: 'user_message'; text: string; attachments?: AttachmentRef[]; clientMessageId?: string }
  /** `agent` names the subagent that wrote it; absent means the main thread. */
  | { type: 'assistant_text'; text: string; agent?: string }
  /**
   * What Claude thought before answering, as the summary Claude gives of it
   * (the raw thinking is not exposed). Shown collapsed; open it to read.
   */
  | { type: 'thinking'; text: string; agent?: string }
  | { type: 'tool_use'; toolUseId?: string; toolName: string; input: unknown; agent?: string }
  | { type: 'tool_result'; toolUseId?: string; summary: string; isError: boolean; agent?: string }
  | { type: 'permission_request'; requestId: string; toolName: string; input: unknown }
  /** Claude asked the user a question (AskUserQuestion tool). */
  | {
      type: 'question_request';
      requestId: string;
      questions: Array<{
        question: string;
        header: string;
        multiSelect?: boolean;
        options: Array<{ label: string; description?: string }>;
      }>;
    }
  | { type: 'permission_resolved'; requestId: string; allowed: boolean; answers?: Record<string, string> }
  | {
      type: 'status';
      status: SessionStatus;
      detail?: string;
      /**
       * Something the user can do about it, offered as a button.
       *
       * "Run this from the Command Palette" is not a fix, it is homework --
       * and for an expired login it is homework the panel could have done,
       * since it already knows which account stopped working.
       */
      action?: 'signin' | 'gemini' | 'claude' | 'codex' | 'codexSignin';
      /** The account the action applies to; null means the default one. */
      account?: string | null;
    }
  | {
      type: 'result';
      summary: string;
      costUsd?: number;
      durationMs?: number;
      /** Total context size after this turn (drives the context ring). */
      contextTokens?: number;
      contextWindow?: number;
      /** Tokens consumed by this turn alone: fresh input + output. */
      turnTokens?: number;
    };

export interface PersistedEvent {
  seq: number;
  ts: number;
  event: ChatEvent;
}

/** A model available to this account, reported by the SDK at init. */
export interface ModelDescriptor {
  value: string;
  displayName: string;
  /**
   * What `value` actually resolves to -- `default` and `opus[1m]` both report
   * `claude-opus-5-5[1m]`. The SDK has always sent this; it was dropped on the
   * way through, which left the panel unable to recognise the model a resumed
   * session told it it was running.
   */
  resolvedModel?: string;
  description?: string;
  effortLevels?: EffortLevel[];
}

/**
 * Plan rate-limit window kinds, as reported by the SDK's live `rate_limit_event`
 * push (`SDKRateLimitInfo.rateLimitType`). This is account-wide, not per-session.
 */
export type RateLimitWindowKind =
  | 'five_hour'
  | 'seven_day'
  | 'seven_day_opus'
  | 'seven_day_sonnet'
  | 'seven_day_overage_included'
  | 'overage';

export type RateLimitStatus = 'allowed' | 'allowed_warning' | 'rejected';

/** One window's last-known state. `resetsAt` is epoch milliseconds. */
export interface RateLimitWindow {
  utilization: number | null;
  resetsAt: number | null;
  status: RateLimitStatus;
}

/** Every window the daemon has heard about so far; absent keys are simply unknown. */
export type RateLimits = Partial<Record<RateLimitWindowKind, RateLimitWindow>>;

/**
 * Everything the daemon knows about plan usage, from two sources that report
 * different halves of it: the live `rate_limit_event` push carries `status` and
 * `resetsAt` but usually no `utilization`, and the SDK's experimental usage call
 * carries `utilization` and `subscription_type` but no status. They are merged
 * per window rather than one replacing the other.
 */
export interface UsageSnapshot {
  windows: RateLimits;
  /** 'pro' | 'max' | 'team' | 'enterprise', or null for API-key/3P sessions. */
  subscriptionType: string | null;
  /**
   * False when plan rate limits don't apply at all (API key, Bedrock, Vertex,
   * or a profile missing the usage scope) — distinct from "not measured yet",
   * so the UI can say so instead of showing a permanently blank meter.
   */
  available: boolean;
}

/** A subagent this session currently has working. */
export interface ActiveAgent {
  id: string;
  description: string;
  /**
   * The SDK task id, when known. Only tasks reported by the CLI's live-task
   * signal have one, and only those can be stopped — an agent inferred purely
   * from message activity has no handle to stop.
   */
  taskId?: string;
  /** e.g. 'agent' or 'bash', straight from the CLI. */
  kind?: string;
}

/** Reply to `startLogin`: open `url`, then send back the code it shows. */
export interface LoginStarted {
  loginId: string;
  url: string;
}

/** An existing Claude Code (CLI / official extension) session on this machine. */
export interface ClaudeSessionCandidate {
  file: string;
  sdkSessionId: string;
  cwd: string;
  title: string;
  mtimeMs: number;
}

/**
 * A Claude credentials/config directory the daemon can point the SDK at via
 * CLAUDE_CONFIG_DIR. `configDir: null` is the default account: env left
 * unset, so the SDK falls back to ~/.claude.
 */
export interface AccountInfo {
  name: string;
  configDir: string | null;
  active: boolean;
  /**
   * What this account's limits looked like when we last had a live query on it.
   *
   * Usage can only be read from a running query, so only the active account has
   * a current reading; the rest carry their last one with the time it was taken,
   * which the menu shows so a stale number is never mistaken for a fresh one.
   */
  lastUsage?: { windows: RateLimits; at: number } | null;
  /** The share of this account's plan kept unused, 0-90 %; at 100 minus it rotation treats the account as spent. */
  reservePercent?: number;
  /**
   * Whether this account has credentials to use.
   *
   * The default account is always listed — it is the normal already-logged-in
   * case, and an ANTHROPIC_API_KEY needs no login file at all — so on a machine
   * that has never run Claude Code the menu showed it, ticked, as the active
   * account while every message failed. Named accounts are only listed once
   * they hold credentials, so this is false only for the default.
   */
  signedIn: boolean;
  /**
   * Whether this account's login has stopped working.
   *
   * Distinct from `signedIn`, which asks whether credentials exist at all: a
   * token that has expired is still on disk, so the account looks fine right
   * up until a message fails on it. Rotation already knows -- it marks such an
   * account unusable and routes around it -- and that knowledge stayed inside
   * the daemon, so anyone picking the account by hand got a silent switch and
   * found out from the next failed turn.
   */
  loginExpired: boolean;
  /** The email this account is signed in as, when its config records one. */
  email?: string;
}

// ---------- MCP servers (/mcp) ----------------------------------------------

/**
 * Where an MCP server stands, as Claude Code reports it. 'configured' is for
 * Antigravity's list, which is read from its config file: nothing there says
 * whether a server is up.
 */
export type McpStatus = 'connected' | 'failed' | 'needs-auth' | 'pending' | 'disabled' | 'configured';

/** One row of the /mcp panel. The daemon decides the actions, so every client offers the same. */
export interface McpServerRow {
  name: string;
  status: McpStatus;
  /** user, project, local, claudeai, managed, plugin, dynamic... as the CLI says it. */
  scope?: string;
  /** http, sse, stdio, ws, or claudeai-proxy. */
  transport?: string;
  /** The URL of a remote server, or the command line of a local one. */
  target?: string;
  error?: string;
  /** How many tools it gives, when connected. */
  tools?: number;
  /** Sign-in can be started here (an http or sse server not from claude.ai). */
  canSignIn: boolean;
  /** Its stored sign-in can be forgotten here. */
  canSignOut: boolean;
  canReconnect: boolean;
  canToggle: boolean;
  /**
   * Said on the row in place of an action it cannot have here: a claude.ai
   * connector signs in at claude.ai, not through this server.
   */
  note?: string;
}

/** Answer to `mcpServers` and to every MCP action: the list as it now stands. */
export interface McpPanel {
  engine: Engine;
  servers: McpServerRow[];
  /** Said above the list: that Claude Code was started to ask, or that this is Antigravity's config. */
  note?: string;
  /**
   * Why the action just asked for failed, when it did: a reconnect or a
   * switch-on that could not start the server still answers the list.
   */
  error?: string;
}

/**
 * Answer to `mcpSignIn`. Open `authUrl` in a browser; the server sends it on to
 * `redirectUri` (a localhost address of the machine Claude Code runs on), and
 * that address -- copied from the browser's address bar, even though the page
 * did not load -- goes back in `mcpSignInCallback`.
 */
export interface McpSignIn {
  server: string;
  authUrl: string;
  redirectUri?: string;
  /**
   * The port Claude Code itself listens on for that redirect. It finishes the
   * sign-in by itself only when the browser runs on the same machine.
   */
  callbackPort?: number;
}

// ---------- task board ------------------------------------------------------

export type BoardStatus = 'working' | 'waiting' | 'stuck' | 'done';

/** One piece of work the owner follows; agents come and go on it. */
export interface BoardTask {
  id: string;
  title: string;
  status: BoardStatus;
  /** 2-6 short names, in order. */
  stages: string[];
  /** Index into `stages`: the one being worked on, not an amount done. */
  stage: number;
  /** What is happening now, in one line. Replaced, never appended to. */
  line?: string;
  /** What the task is and why, shown when it is opened. */
  about?: string;
  /** A few words per stage, by stage name. */
  stageNotes?: Record<string, string>;
  updatedAt: number;
  doneAt?: number;
  /** A job Claude cannot see, such as one on another machine, and when the main agent last said it was running. */
  outside?: string;
  outsideAt?: number;
  /** Where the chat was when this task last changed, for "Show in chat". */
  chatSeq: number;
}

/** A choice only the owner can make. Answering sends an ordinary chat message. */
export interface BoardDecision {
  id: string;
  title: string;
  detail?: string;
  options: string[];
  askedAt: number;
  /** Set once the owner's answer reached the chat; the main agent then clears it. */
  answer?: string;
}

export type BoardChangeKind = 'added' | 'stage' | 'stuck' | 'started' | 'restarted' | 'done' | 'removed';

export interface BoardChange {
  /** Counts up for the life of the board: "since you looked" compares these, never clocks. */
  n: number;
  at: number;
  taskId: string;
  title: string;
  kind: BoardChangeKind;
  from?: string;
  to?: string;
}

/** A chat's task board. Only the chat's main agent writes it. */
export interface Board {
  note?: string;
  /** The task the main agent itself is on. */
  now?: string;
  updatedAt: number;
  tasks: BoardTask[];
  decisions: BoardDecision[];
  /** The newest changes, oldest first; bounded. */
  changes: BoardChange[];
  /** The last change number given out, so it survives `changes` being trimmed. */
  lastChange: number;
}

/** What a chat's board says in one line of the list of chats. */
export interface ChatHead {
  sessionId: string;
  /** What its main agent, or its first task at work, is doing now. Only while the chat works. */
  line?: string;
  /** How far that task is through its stages, 0..1. */
  progress?: number;
  /** The newest question waiting on the owner. */
  ask?: string;
  askedAt?: number;
}

/** A subagent at work right now, from Claude's own progress reports. */
export interface BoardAgent {
  id: string;
  description: string;
  /** The board task it works on; absent when the main agent did not say. */
  task?: string;
  /** Which of the task's stages, when that is known. */
  stage?: string;
  /** The main agent itself, or one of its background commands; absent for an agent. */
  kind?: 'main' | 'command';
  startedAt: number;
  steps: number;
  lastTool?: string;
}

export type Request =
  | { id: number; op: 'hello'; protocolVersion: number }
  | { id: number; op: 'listSessions' }
  | { id: number; op: 'createSession'; cwd: string; title?: string; engine?: Engine }
  /**
   * Move a chat to the other engine. Its next turn runs there, told what
   * happened in the chat since that engine last ran it. Answers SessionInfo.
   */
  | { id: number; op: 'setSessionEngine'; sessionId: string; engine: Engine }
  /** Gemini models (Antigravity's list). Answers EngineModel[]. */
  | { id: number; op: 'listGeminiModels' }
  /** Antigravity installed / signed in / quota. Answers GeminiStatus. */
  | { id: number; op: 'geminiStatus' }
  /**
   * Start signing Antigravity in with Google. Answers `{ loginId, url }`:
   * open the url, then send the code (or the address landed on) with
   * `finishGeminiLogin`.
   */
  | { id: number; op: 'startGeminiLogin'; name?: string }
  /** Answers GeminiStatus once signed in; an error when the code is refused. */
  | { id: number; op: 'finishGeminiLogin'; loginId: string; code: string }
  | { id: number; op: 'cancelGeminiLogin'; loginId: string }
  | { id: number; op: 'listGeminiAccounts' }
  /** `configDir: null` switches back to the default Gemini account (`~/.gemini`). */
  | { id: number; op: 'setGeminiAccount'; configDir: string | null }
  /** Move one chat to a Gemini account; every other chat stays where it is. */
  | { id: number; op: 'setSessionGeminiAccount'; sessionId: string; configDir: string | null }
  /** Codex models (`model/list`). Answers EngineModel[]. */
  | { id: number; op: 'listCodexModels' }
  /** Codex installed / signed in / limits. Answers CodexStatus. */
  | { id: number; op: 'codexStatus' }
  /** Install Codex on the server if missing. Answers CodexStatus. */
  | { id: number; op: 'installCodex' }
  /**
   * Sign a Codex account in with ChatGPT (device code). `name` absent = the
   * default ~/.codex. Answers CodexLogin; the codexAccounts push follows when done.
   */
  | { id: number; op: 'startCodexLogin'; name?: string }
  | { id: number; op: 'cancelCodexLogin'; loginId: string }
  /** Answers CodexAccountInfo[]. */
  | { id: number; op: 'listCodexAccounts' }
  /** `configDir: null` switches back to the default Codex account (`~/.codex`). */
  | { id: number; op: 'setCodexAccount'; configDir: string | null }
  /** Move one chat to a Codex account; every other chat stays where it is. */
  | { id: number; op: 'setSessionCodexAccount'; sessionId: string; configDir: string | null }
  /** Per-account reserve for a Codex account; answers CodexAccountInfo[]. */
  | { id: number; op: 'setCodexAccountReserve'; configDir: string | null; percent: number }
  /**
   * A new chat carrying on from this one: same folder and settings, its
   * history shown, the conversation branched on its first message so the
   * original is untouched. Answers the new chat's SessionInfo.
   */
  | { id: number; op: 'forkSession'; sessionId: string }
  /** Move a chat to another folder; its next turn runs there, history intact. Refused mid-turn. */
  | { id: number; op: 'setSessionCwd'; sessionId: string; cwd: string }
  /**
   * `limit` caps how many events come back, keeping the newest. A long-running
   * session can hold tens of thousands; replaying all of them would ship
   * megabytes to the webview and then block its renderer building the DOM.
   */
  | { id: number; op: 'attach'; sessionId: string; sinceSeq: number; limit?: number }
  | { id: number; op: 'detach'; sessionId: string }
  /**
   * Where a chat is working, as the panel's branch chip shows it: its own
   * checkout (branch or worktree) plus any agent worktree its processes are
   * in. Answers `{ places: Array<{ name, branch, path, worktree, current }> }`.
   */
  | { id: number; op: 'workPlaces'; sessionId: string }
  /**
   * The Android app's newest release: `{ tag, version, name, size, path? }`.
   * With `download`, fetched to this machine first, and `path` is then
   * servable from the gateway's /file.
   */
  | { id: number; op: 'appRelease'; download?: boolean }
  /**
   * Upload a file from a client not on this machine, a chunk at a time. Answers
   * `{ received, path? }`: where the next chunk must start, and once `done`,
   * the file's path here -- which is then sent as a `{ kind: 'file' }`
   * attachment. A chunk at the wrong offset writes nothing and just answers
   * where to carry on, so a retried or out-of-order chunk is harmless.
   */
  /** A phone's Firebase token, so notifications reach it through Google. Answers `{ enabled }`: whether this server can send them. */
  /**
   * `kinds`: which notices this phone shows ('attention', 'done'); the rest
   * are not sent, so a switched-off kind no longer wakes the phone to be thrown
   * away. Absent means all.
   */
  | { id: number; op: 'registerPush'; token: string; kinds?: string[] }
  | { id: number; op: 'unregisterPush'; token: string }
  /**
   * The Mac app lets chats use its Mac (see macBridge.ts). `run` is new each
   * time the app starts. Answers `{ calls }`: the ids still waited for.
   * `mac_call` pushes follow, each answered with macResult.
   */
  | { id: number; op: 'macHello'; run: string; name: string; os?: string; version?: string }
  /** The owner switched that off. */
  | { id: number; op: 'macBye' }
  /** A call is waiting for the owner's OK, or runs; `output` is all of it so far. */
  | { id: number; op: 'macProgress'; callId: string; state: 'asking' | 'running'; output?: string }
  | { id: number; op: 'macResult'; callId: string; text: string; isError?: boolean; image?: { data: string; mimeType: string } }
  | { id: number; op: 'uploadChunk'; sessionId: string; uploadId: string; name: string; offset: number; data: string; done?: boolean }
  /**
   * Older events, for scrolling back: the newest `limit` before `beforeSeq`.
   * Answers `{ events, hasEarlier }`. Read-only, so it neither attaches nor
   * subscribes -- a phone paging back through a long chat is just reading.
   */
  | { id: number; op: 'history'; sessionId: string; beforeSeq: number; limit?: number }
  /**
   * Answers `{ duplicate: true }`, and sends nothing, when a message with the
   * same `clientMessageId` is already in the transcript: a retry from a client
   * that never saw the first acknowledgement.
   */
  | { id: number; op: 'sendMessage'; sessionId: string; text: string; attachments?: Attachment[]; clientMessageId?: string; /** The board decision this message answers: marked answered with it. */ boardAnswer?: { decisionId: string; option: string } }
  /**
   * Follow a chat's task board without attaching to the chat, so the phone
   * showing the board is not sent the chat's whole stream. Answers the board,
   * or null when it has none; `board` pushes follow until unwatchBoard.
   */
  | { id: number; op: 'watchBoard'; sessionId: string }
  | { id: number; op: 'unwatchBoard'; sessionId: string }
  /** A line from every board that has something for the list of chats. Answers ChatHead[]. */
  | { id: number; op: 'chatHeads' }
  /** The subagents at work in a chat now. Asked for only while a task is open. */
  | { id: number; op: 'boardAgents'; sessionId: string }
  /** One agent's events after `sinceSeq`, while it is open on a phone. Answers AgentLog. */
  | { id: number; op: 'agentLog'; sessionId: string; agentId: string; sinceSeq: number }
  /**
   * What the main agent and the owner last said to each other, replies after
   * `sinceSeq` only, and what is running. Answers TalkState; `talk` pushes
   * follow to whoever follows the chat's board.
   */
  | { id: number; op: 'talk'; sessionId: string; sinceSeq: number }
  | { id: number; op: 'interrupt'; sessionId: string }
  | { id: number; op: 'permission'; sessionId: string; requestId: string; allow: boolean; message?: string; answers?: Record<string, string> }
  | { id: number; op: 'setPermissionMode'; sessionId: string; mode: PermissionMode }
  /** Super bypass on or off; on also turns bypassPermissions on, off leaves the mode alone. */
  | { id: number; op: 'setAutoApprove'; sessionId: string; on: boolean }
  | { id: number; op: 'renameSession'; sessionId: string; title: string }
  /** undefined = leave unchanged; null = reset to default. */
  | { id: number; op: 'setSessionOptions'; sessionId: string; model?: string | null; effort?: EffortLevel | null }
  | { id: number; op: 'listModels' }
  | { id: number; op: 'listRateLimits' }
  | { id: number; op: 'listClaudeSessions' }
  | { id: number; op: 'importClaudeSession'; file: string }
  | { id: number; op: 'deleteSession'; sessionId: string }
  | { id: number; op: 'listAccounts' }
  /**
   * Daemon-side preferences owned by VS Code settings. The daemon cannot read
   * them itself, so the extension pushes them on connect and on change.
   */
  | { id: number; op: 'setOptions'; switchAccountOnLimit?: boolean }
  /**
   * Sign in to a new account without a terminal. The daemon drives the CLI with
   * piped stdio, which selects the hosted-callback flow rather than the
   * localhost one the TTY path assumes — wrong whenever the browser is not on
   * the same machine as the daemon.
   */
  /**
   * purpose 'token': `claude setup-token` for that account -- a long-lived
   * token for another program (a bot). submitLoginCode then answers
   * `{ ok, token }`; the token is not stored, and the account in use is not changed.
   */
  | { id: number; op: 'startLogin'; name: string; purpose?: 'login' | 'token' }
  | { id: number; op: 'submitLoginCode'; loginId: string; code: string }
  | { id: number; op: 'cancelLogin'; loginId: string }
  /**
   * The chat's MCP servers, what `/mcp` shows in the terminal. A Claude chat
   * with no Claude Code running starts one to ask (nothing is sent to Claude);
   * a Gemini chat lists Antigravity's configured servers. Answers McpPanel.
   */
  | { id: number; op: 'mcpServers'; sessionId: string }
  /** Answers McpPanel. */
  | { id: number; op: 'mcpReconnect'; sessionId: string; server: string }
  /** Switch a server off or on, as the terminal's /mcp does. Answers McpPanel. */
  | { id: number; op: 'mcpSetEnabled'; sessionId: string; server: string; enabled: boolean }
  /** Start signing in to a server. Answers McpSignIn. */
  | { id: number; op: 'mcpSignIn'; sessionId: string; server: string }
  /** The address the browser was sent to after signing in. Answers McpPanel. */
  | { id: number; op: 'mcpSignInCallback'; sessionId: string; server: string; callbackUrl: string }
  /** Forget a server's stored sign-in. Answers McpPanel. */
  | { id: number; op: 'mcpSignOut'; sessionId: string; server: string }
  /** Stop one running subagent. Needs the SDK task id, not the tool_use id. */
  | { id: number; op: 'stopAgent'; sessionId: string; taskId: string }
  /** `configDir: null` switches back to the default account. */
  | { id: number; op: 'setAccount'; configDir: string | null }
  /** Move one chat to an account; every other chat stays where it is. */
  | { id: number; op: 'setSessionAccount'; sessionId: string; configDir: string | null }
  /** Keep this share (0-90 %) of an account unused: at 100 minus it, chats move to an account with room. */
  | { id: number; op: 'setAccountReserve'; configDir: string | null; percent: number }
  // ---- for the mobile client, served through the gateway ----
  /** CPU, memory, swap, load and disk of the machine the daemon runs on. */
  | { id: number; op: 'serverStats' }
  /** A directory listing. Read-only; absolute paths only. */
  | { id: number; op: 'fsList'; path: string }
  /** Make one new folder (the parent must exist). Answers `{ path }`. */
  | { id: number; op: 'fsMkdir'; path: string }
  /**
   * A source file coloured as VS Code colours it (Shiki): `{ language, theme,
   * fg, bg, lines: [text, colour | null, style][][], truncated, size }`.
   * `theme` is 'light-plus' (Light+) or 'dark-vs' (Dark (Visual Studio));
   * absent or unknown is Light+, so older apps get what they always did. The
   * answer's `theme` says which was used: an older daemon ignores the field.
   */
  | { id: number; op: 'fsHighlight'; path: string; theme?: string }
  /** One page of a file; text when it is text, else base64. */
  | { id: number; op: 'fsRead'; path: string; offset?: number; length?: number }
  /**
   * Subscribe to every session's events at once, for the feed across all
   * chats. Answers with the most recent ones; after that they arrive as
   * ordinary `event` pushes, each carrying its sessionId.
   */
  | { id: number; op: 'feed'; limit?: number }
  | { id: number; op: 'unfeed' }
  /** The top processes by CPU and by memory, with orphans and protected ones flagged. */
  | { id: number; op: 'processes'; limit?: number }
  /** Signal a process (and with `tree`, everything under it). Refuses protected ones. */
  | { id: number; op: 'killProcess'; pid: number; signal?: 'SIGTERM' | 'SIGKILL'; tree?: boolean }
  /** Stop every process whose working directory has been deleted. */
  | { id: number; op: 'reapOrphans'; signal?: 'SIGTERM' | 'SIGKILL' };

export type Push =
  | { kind: 'event'; sessionId: string; event: PersistedEvent }
  /** Broadcast when the daemon (re)learns the account's model list. */
  | { kind: 'models'; models: ModelDescriptor[] }
  /**
   * Which subagents a session has working. Pushed on change and when one goes
   * quiet long enough to stop counting; there is no "agent finished" event to
   * key off, so this is derived from recent activity.
   */
  | { kind: 'agents'; sessionId: string; agents: ActiveAgent[] }
  /** Broadcast when a plan rate-limit window changes; account-wide. */
  | { kind: 'rateLimits'; usage: UsageSnapshot }
  /** Live-only streaming text; not persisted, superseded by the next assistant_text event. */
  | { kind: 'delta'; sessionId: string; text: string }
  /** Thinking as it streams, before its `thinking` event lands. */
  | { kind: 'thinking_delta'; sessionId: string; text: string }
  /** A watched chat's board changed (see watchBoard); null when it is gone. */
  | { kind: 'board'; sessionId: string; board: Board | null }
  /** In a followed chat: a new reply, a message waiting for one, or a change in what is running. */
  | { kind: 'talk'; sessionId: string; reply?: TalkReply; asked: TalkMessage[]; activity: ChatActivity }
  /** To the Mac app only: something a chat wants done on the Mac, or no longer does. */
  | { kind: 'mac_call'; callId: string; sessionId: string; title: string; tool: string; args: Record<string, unknown> }
  | { kind: 'mac_cancel'; callId: string }
  | { kind: 'sessions_changed' }
  /** Broadcast whenever the active account or the set of known accounts changes. */
  | { kind: 'accounts'; accounts: AccountInfo[] }
  /** Broadcast whenever the active Gemini account or the set of known Gemini accounts changes. */
  | { kind: 'geminiAccounts'; accounts: GeminiAccountInfo[] }
  /** Broadcast whenever the active Codex account or the set of known Codex accounts changes. */
  | { kind: 'codexAccounts'; accounts: CodexAccountInfo[] };

export type ServerMessage =
  | { kind: 'response'; id: number; ok: true; result?: unknown }
  | { kind: 'response'; id: number; ok: false; error: string }
  | Push;
