import { shareAccountSetup } from './sharedSetup.js';
import { syncGeminiSetup } from './geminiSetup.js';
import type { BoardAccess } from './boardMcp.js';
import { MacBridge, type MacOpen } from './macBridge.js';
import type { MacUse } from './macMcp.js';
import { TokenMeter } from './tokenFlow.js';
import { findGitDir, registeredWorktrees, workPlaces } from './gitBranch.js';
import { dirsInUseBySession } from './activeDirs.js';
import { appRelease } from './appRelease.js';
import { FcmSender, PushTokens, createPush } from './push.js';
import { coalescingSender } from './coalesce.js';
import { Boards } from './board.js';
import { HANDOVER, HeldChats, Holding, MOVED, askToHandOver, httpSocketOf, makesWay, serveWire, type HeldState } from './handover.js';
import { cleanVersions } from './stage.js';
import { Engines, type EngineRef } from './engines.js';
import { allLogFiles, countAhead, loadTailAndCount } from './logStore.js';
import { isLoopbackRequest, handleBoardMcpRequest } from './boardMcp.js';
import { handleMacMcpRequest } from './macMcp.js';
import { chatHead } from './chatHead.js';
import { assignWork, differences, mainTask, placed, taskWork, type Running } from './taskWork.js';
import { Talks } from './talk.js';
import { ChatAccounts } from './chatAccounts.js';
import { shouldActivateAfterSignIn } from './signInPolicy.js';
import { accessTokenOf, fetchAccountLimits } from './accountLimits.js';
import { newestOfEachFamily } from './modelList.js';
import { handleHttpUpload, keepImageCopies, loadImageData, uploadChunk, uploadTiming } from './uploads.js';
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import net from 'node:net';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { query } from '@anthropic-ai/claude-agent-sdk';
import type {
  AccountInfo,
  BoardAgent,
  EngineModel,
  ChatActivity,
  CodexAccountInfo,
  CodexStatus,
  GeminiAccountInfo,
  GeminiStatus,
  ModelDescriptor,
  PersistedEvent,
  RateLimits,
  Request,
  ServerMessage,
  SessionInfo,
  TalkReply,
  TalkState,
  UsageSnapshot,
} from '@claude-persist/shared';
import type { HelloResult } from '@claude-persist/shared';
import { PROTOCOL_VERSION } from '@claude-persist/shared';
import { NO_CLAUDE_MESSAGE, claudeExecutable } from './claudeExecutable.js';
import { AccountUsageStore, CodexUsageStore, GeminiUsageStore } from './accountUsage.js';
import type { ChatView, Hands, HandsHost } from './hands.js';
import { baseDir, heldDir, enginesDir, versionsDir, handsConfigPath, handsJobsPath, boardPath, talkPath, ensureDirs, gatewayPort, gatewayProtect, socketPath, socketIsFile, lockPath, sessionLogPath, logPath, pendingTurnSessionIds, pendingTurnPath, leftPath } from './paths.js';
import { isAlive, lockText, releaseLock } from './lock.js';
import { inOneLook } from './oneLook.js';
import { claimOwnership } from './ownership.js';
import { Registry, type SessionMeta } from './registry.js';
import { DaemonSession } from './session.js';
import { panel, reconnect as mcpReconnect, setEnabled as mcpSetEnabled, signIn as mcpSignIn, signOut as mcpSignOut, submitCallback as mcpSubmitCallback } from './mcpPanel.js';
import { GEMINI_STATUS_TTL_MS, GeminiLogins, GeminiState, agyAcpCommand, agyBinary, geminiQuotaBack, splitGeminiModelId } from './gemini.js';
import { GeminiAccountsStore, GeminiRotation, geminiAccountEmail, geminiAccountIdentity, shareGeminiConfig } from './geminiAccounts.js';
// codex-core: the Codex engine's runner side (see the "Codex core wiring" block).
import { codexHomes, codexMcpServers, codexSharedHome, shareCodexThreads, syncCodexSetup } from './codexSetup.js';
import { CODEX_STATUS_TTL_MS, CodexInstaller, CodexLogins, CodexState, codexAppServerCommand, codexBinary, codexInstallDir, codexLimitsFrom, type CodexCommand } from './codexServer.js';
import { CodexAccountsStore, CodexRotation, codexAccountDirs, codexLimitBack, hasCodexCredentials, type CodexKnown } from './codexAccounts.js';
import { fetchOpenIncidents } from './statusPage.js';
import type { StatusIncident } from './statusPage.js';
import { importClaudeSession, listClaudeSessions } from './importer.js';
import { accountEmail, accountIdentity, accountSignedIn, accountsStore, shareUserConfig } from './accounts.js';
import { LoginManager } from './login.js';
import { applyRateLimitEvent, applyUsageResponse } from './usage.js';
import { StatsSampler } from './serverStats.js';
import { listDirectory, makeDirectory, readFileSlice } from './fsView.js';
import { ProcessSampler, childrenFrom, killProcess, realProcSource } from './processes.js';
import {
  type IdentityOf,
  type RotationState,
  SWITCH_SETTLE_MS,
  accountForRetry,
  accountKey,
  nextUsableAccount,
  planAfterLimit,
  withLoginExpiry,
} from './rotation.js';
import { ReserveStore, reserveReachedUntil } from './reserve.js';

/**
 * Group accounts by the login they share. Read fresh rather than cached: these
 * decisions happen only on a rate limit, and a stale identity after a re-login
 * would silently merge or split accounts.
 */
const identityOf: IdentityOf = (account) =>
  accountIdentity(account.configDir) ?? accountKey(account.configDir);

/**
 * Logging comes first and degrades rather than failing, because a crash during
 * module init used to leave no trace anywhere: the uncaughtException handlers
 * were installed at the *bottom* of this file — after ensureDirs() and the log
 * stream had already run — and the extension spawns us with stdio:'ignore', so
 * an unwritable ~/.claude-persist produced a daemon that died silently and an
 * extension that could only report "could not start".
 *
 * The append is synchronous on purpose. A buffered WriteStream drops whatever
 * was written immediately before a process.exit(), which is exactly when this
 * log matters — "daemon already running, exiting" and the server-error path both
 * exit on the next line, and both messages were being lost. This is a
 * lifecycle-only log (a handful of lines per daemon lifetime), so appendFileSync
 * costs nothing next to being able to diagnose a daemon that won't start.
 */
function logLine(text: string): void {
  const line = `${new Date().toISOString()} ${text}\n`;
  try {
    fs.appendFileSync(logPath, line);
  } catch {
    process.stderr.write(line);
  }
}

// Deliberately non-fatal: an uncaught error in one session's callback should
// not take down every other live session with it.
process.on('uncaughtException', (err) => logLine(`uncaught: ${err.stack ?? err.message}`));
process.on('unhandledRejection', (err) => logLine(`unhandled rejection: ${String(err)}`));

try {
  ensureDirs();
} catch (err) {
  logLine(`fatal: cannot create ${logPath}'s directory: ${String(err)}`);
  process.exit(1);
}

/**
 * Events replayed to a freshly attached panel. Chosen so a huge transcript
 * opens instantly; "Load earlier" widens the window on demand.
 */
const DEFAULT_REPLAY_LIMIT = 400;
/** How many of the newest chats the feed is made of. */
const FEED_SESSIONS = 30;

/**
 * Started to take over (see handover.ts): from here on the older daemon serves
 * nobody and writes to none of the shared files, so they can be read. What
 * this one needs to serve is loaded first: the gap in between is what a client
 * notices.
 */
const takenOver = await (async (): Promise<{ mac?: MacOpen } | null> => {
  const wanted = process.env.CLAUDE_PERSIST_TAKEOVER;
  delete process.env.CLAUDE_PERSIST_TAKEOVER; // not for the engines started from here
  if (!wanted || !socketIsFile || !fs.existsSync(socketPath)) return null;
  if (gatewayPort() !== null) await import('./gateway.js').catch(() => undefined);
  countAhead(FEED_SESSIONS, 3000);
  try {
    const got = await askToHandOver(socketPath, { pid: process.pid, entry: process.argv[1] ?? '', version: process.env.CLAUDE_PERSIST_VERSION ?? null });
    logLine('took over from the version before this one');
    return got;
  } catch (err) {
    logLine(`not taking over: ${err instanceof Error ? err.message : String(err)}`);
    // Another was let in just now, and has yet to listen: it goes first.
    if ((err as NodeJS.ErrnoException).code !== 'ECONNREFUSED') await new Promise((r) => setTimeout(r, 1000));
    return null;
  }
})();

const registry = new Registry();
const quarantined = registry.load();
if (quarantined) {
  logLine(`registry was unreadable and has been moved to ${quarantined}; starting with no sessions`);
}

const sessions = new Map<string, DaemonSession>();

// Phone notifications through Google, when its service account key is here.
const push = createPush({
  sender: FcmSender.fromFile(path.join(baseDir, 'fcm-service-account.json')),
  tokens: new PushTokens(path.join(baseDir, 'push-tokens.json')),
  log: (m) => logLine(m),
});
/** sessionId -> set of client connections subscribed to it */
const subscribers = new Map<string, Set<Client>>();

/** A connection: the editor over the Unix socket, or the phone over the gateway. */
interface Client {
  send(message: ServerMessage): void;
  attached: Set<string>;
  /** Chats whose task board this connection follows. */
  boards: Set<string>;
  /** On the Unix socket: a program of this user on this machine, not a phone. */
  local?: boolean;
  /** Stops whatever the connection keeps running (its text gathering). */
  dispose?: () => void;
}

/** Each chat's task board, sent to the phones following it. */
const boards = new Boards(boardPath, {
  changed(sessionId, board) {
    holding?.push({ kind: 'board', sessionId, board });
    for (const client of clients) if (client.boards.has(sessionId)) client.send({ kind: 'board', sessionId, board });
    // What is running is shown by the board's own tasks and stages.
    activityChanged(sessionId);
  },
  asked(sessionId, decision) {
    if (holding) return holding.push({ kind: 'held_decision', sessionId, decisionId: decision.id, title: decision.title });
    decisionAsked(sessionId, decision.id, decision.title);
  },
  settled(sessionId, decisionId) {
    if (holding) return holding.push({ kind: 'held_decision', sessionId, decisionId });
    decisionSettled(sessionId, decisionId);
  },
});
function decisionAsked(sessionId: string, decisionId: string, title: string): void {
  void push.notify({ kind: 'attention', sessionId, title: registry.get(sessionId)?.title || 'Claude', text: title, requestId: `board:${decisionId}` });
  hands?.onDecision(sessionId, title);
}
function decisionSettled(sessionId: string, decisionId: string): void {
  void push.notify({ kind: 'resolved', sessionId, title: '', text: '', requestId: `board:${decisionId}` });
}
/** What the owner's assistant asked for, when it is let in (see hands.ts). */
let hands: Hands | null = null;
const talks = new Talks(
  talkPath,
  (sessionId) => {
    if (held.has(sessionId)) return []; // its holder keeps the file up to date
    const session = getSession(sessionId);
    return session.eventsSince(Math.max(0, session.eventCount - 1000), 1000).events;
  },
  logLine,
);
const NOTHING_RUNNING: ChatActivity = { running: false, agents: 0, background: 0 };
const NO_WORK: Running = { agents: [], commands: [], inTurn: false };
const runningIn = (sessionId: string): Running => sessions.get(sessionId)?.running ?? NO_WORK;

function activityOf(sessionId: string): ChatActivity {
  const work = taskWork(boards.get(sessionId), runningIn(sessionId));
  // For apps that only count agents.
  const byTask = Object.fromEntries(Object.entries(work).filter(([, w]) => w.agents > 0).map(([id, w]) => [id, w.agents]));
  return { ...(sessions.get(sessionId)?.activity ?? NOTHING_RUNNING), byTask, work };
}

/** Everything at work, for an open task: the main agent first, then agents, then its commands. */
function workIn(sessionId: string): BoardAgent[] {
  const session = sessions.get(sessionId);
  if (!session) return [];
  const board = boards.get(sessionId);
  const running = session.running;
  const task = board ? mainTask(board, running) : undefined;
  const main: BoardAgent[] = task ? [{ id: 'main', kind: 'main', description: 'Main agent', task, steps: 0, ...session.mainWork }] : [];
  return [...main, ...placed(board, running)];
}

function sendTalk(sessionId: string, reply?: TalkReply): void {
  const watching = [...clients].filter((c) => c.boards.has(sessionId));
  if (watching.length === 0 && !holding) return;
  const activity = activityOf(sessionId);
  sentActivity.set(sessionId, JSON.stringify(activity));
  const message = { kind: 'talk' as const, sessionId, ...(reply ? { reply } : {}), asked: talks.get(sessionId).asked, activity };
  holding?.push(message);
  for (const client of watching) client.send(message);
}

/** What each chat's phones were last told is running, so a step that changes nothing sends nothing. */
const sentActivity = new Map<string, string>();
const activityTimers = new Map<string, NodeJS.Timeout>();
/** Chats with agents at work, so every client's list is told when that starts and stops, and only then. */
const withAgents = new Set<string>();

/** Agents start in bursts: a phone is told once a second at most, where they ended up. */
function activityChanged(sessionId: string): void {
  if (activityTimers.has(sessionId)) return;
  const timer = setTimeout(() => {
    activityTimers.delete(sessionId);
    // Closed since, to go on in the newer daemon: telling its state would open it here again.
    if (holding && !sessions.has(sessionId)) return;
    const activity = activityOf(sessionId);
    if (activity.agents > 0 !== withAgents.has(sessionId)) {
      if (activity.agents > 0) withAgents.add(sessionId);
      else withAgents.delete(sessionId);
      broadcastAll({ kind: 'sessions_changed' });
    }
    if (JSON.stringify(activity) !== sentActivity.get(sessionId)) sendTalk(sessionId);
  }, 1000);
  timer.unref();
  activityTimers.set(sessionId, timer);
}

/**
 * Loaded apart from everything else: it needs a package nothing else does,
 * and a chat must start without its board rather than not start at all.
 */
const boardTool = await import('./boardTool.js').catch((err: unknown) => {
  logLine(`task boards are off: ${err instanceof Error ? err.message : String(err)}`);
  return null;
});

/** The owner's Mac in Claude chats; like the board, never a reason for the server not to start. */
const macTool = await import('./macTool.js').catch((err: unknown) => {
  logLine(`the Mac's tools are off for Claude: ${err instanceof Error ? err.message : String(err)}`);
  return null;
});

/** Clients following every session at once: the phone's feed across all chats. */
const feedSubscribers = new Set<Client>();

/**
 * What the feed carries. The rest -- tool calls, results, status ticks -- is
 * the detail of a chat, not news from it, and on a bad network it is most of
 * the bytes.
 */
// Tool calls and their results too: the phone shows the feed as one long chat
// across every running agent, tool cards and all, not as a list of headlines.
const FEED_EVENT_TYPES = new Set([
  'user_message',
  'assistant_text',
  'tool_use',
  'tool_result',
  'permission_request',
  'question_request',
  // So a phone hears that a request was answered -- here, in the editor, by
  // anyone -- and can take down its notification and resolve the card.
  'permission_resolved',
  'result',
]);

function broadcast(sessionId: string, message: ServerMessage): void {
  if (holding) return holding.push(message as unknown as Record<string, unknown>);
  const subs = subscribers.get(sessionId);
  for (const client of subs ?? []) client.send(message);
  if (message.kind === 'event' && FEED_EVENT_TYPES.has(message.event.event.type)) {
    // Once only: a client attached to this chat already has it.
    for (const client of feedSubscribers) if (!subs?.has(client)) client.send(message);
  }
}

function broadcastAll(message: ServerMessage): void {
  // Lists and accounts are the newer daemon's to tell; the chats held here are all it needs.
  if (holding) return holding.changed();
  for (const client of clients) client.send(message);
}

// ---------- model list (learned from the SDK, never hardcoded) --------------

let modelCache: ModelDescriptor[] | null = null;
let modelProbe: Promise<ModelDescriptor[]> | null = null;

function toDescriptors(models: unknown[]): ModelDescriptor[] {
  const out: ModelDescriptor[] = [];
  for (const raw of models) {
    const m = raw as Record<string, unknown>;
    if (typeof m.value !== 'string') continue;
    out.push({
      value: m.value,
      displayName: typeof m.displayName === 'string' ? m.displayName : m.value,
      ...(typeof m.description === 'string' ? { description: m.description } : {}),
      ...(Array.isArray(m.supportedEffortLevels)
        ? { effortLevels: m.supportedEffortLevels as ModelDescriptor['effortLevels'] }
        : {}),
    });
  }
  return out;
}

function cacheModels(models: unknown[]): void {
  const descriptors = newestOfEachFamily(toDescriptors(models));
  if (descriptors.length === 0) return;
  const changed = JSON.stringify(descriptors) !== JSON.stringify(modelCache);
  modelCache = descriptors;
  if (changed) broadcastAll({ kind: 'models', models: descriptors });
}

/** No session has run yet: launch a throwaway query just for the init handshake. */
function probeModels(): Promise<ModelDescriptor[]> {
  if (modelCache) return Promise.resolve(modelCache);
  if (modelProbe) return modelProbe;
  modelProbe = (async () => {
    const idleInput = (async function* () {
      await new Promise(() => undefined); // never yields; closed via close()
    })() as AsyncIterable<never>;
    const q = query({ prompt: idleInput, options: { cwd: os.homedir() } });
    try {
      const init = await q.initializationResult();
      if (Array.isArray(init.models)) cacheModels(init.models);
      // Same throwaway query also seeds plan usage, so a freshly started daemon
      // can fill the status bar before any session has run a turn.
      await fetchUsageFrom(q);
    } finally {
      try {
        q.close();
      } catch {
        // already closed
      }
      modelProbe = null;
    }
    return modelCache ?? [];
  })();
  return modelProbe;
}

// ---------- accounts -------------------------------------------------------

/**
 * How often to notice an account appearing or being logged into.
 *
 * Polled rather than watched: logging in writes `.credentials.json` *inside* an
 * existing account directory, which a non-recursive fs.watch on the parent never
 * sees, and recursive watch is not dependable across platforms. The scan is a
 * readdir plus one existsSync per account, so at this interval the cost is
 * nothing next to keeping a watcher per directory correct.
 */
const ACCOUNTS_POLL_MS = 5000;

let lastAccountsJson = '';

/** Broadcast the account list, remembering it so the poller only fires on change. */
/** The account list, each entry carrying the last limits we saw for it. */
function accountsWithUsage(accounts: AccountInfo[] = accountsStore.list()): AccountInfo[] {
  // The one place every list the client sees passes through, so the expiry
  // rotation knows about is attached here rather than at each call site.
  return withLoginExpiry(accounts, rotation, identityOf).map((account) => {
    const email = accountEmail(account.configDir);
    return {
      ...account,
      lastUsage: accountUsage.get(accountKey(account.configDir)) ?? null,
      reservePercent: reserves.get(accountKey(account.configDir)),
      ...(email ? { email } : {}),
    };
  });
}

function broadcastAccounts(accounts: AccountInfo[]): void {
  const withUsage = accountsWithUsage(accounts);
  lastAccountsJson = JSON.stringify(withUsage);
  broadcastAll({ kind: 'accounts', accounts: withUsage });
}

/**
 * Notice accounts added or logged into outside the extension.
 *
 * Without this the daemon only rescanned when asked, so an account you had just
 * logged into via `claude /login` stayed missing from the model menu until the
 * window was reloaded.
 */
/**
 * Every account's limits, read with its own login (see accountLimits.ts), so
 * Settings shows each one's usage and reset time, not only the account in use.
 */
const LIMITS_POLL_MS = 5 * 60_000;
async function readAllLimits(): Promise<void> {
  let changed = false;
  for (const account of accountsStore.list()) {
    const token = accessTokenOf(account.configDir);
    if (!token) continue;
    const windows = await fetchAccountLimits(token);
    if (windows && Object.keys(windows).length > 0 && accountUsage.record(accountKey(account.configDir), windows)) changed = true;
    keepReserve(account.configDir);
  }
  if (changed) broadcastAll({ kind: 'accounts', accounts: accountsWithUsage() });
}

function syncSharedSetup(dirs: { claudeDir: string; accountsDir: string }): void {
  const defaultClaudeJson = path.join(path.dirname(dirs.claudeDir), '.claude.json');
  shareUserConfig(dirs.claudeDir, dirs.accountsDir, logLine);
  // MCP servers, plugins and settings (and their logins) the same in every account.
  try {
    shareAccountSetup({ claudeDir: dirs.claudeDir, defaultClaudeJson, accountsDir: dirs.accountsDir }, logLine);
  } catch (err) {
    logLine(`sharing the account setup failed: ${String(err)}`);
  }
  try {
    syncGeminiSetup(
      {
        claudeDir: dirs.claudeDir,
        defaultClaudeJson,
        accountsDir: dirs.accountsDir,
        geminiConfigDir: path.join(path.dirname(dirs.claudeDir), '.gemini', 'config'),
      },
      logLine,
    );
  } catch (err) {
    logLine(`syncing Gemini setup failed: ${String(err)}`);
  }
  syncCodexHomes(dirs.claudeDir); // codex-core
}

function pollAccounts(): void {
  const accounts = accountsStore.list();
  if (JSON.stringify(accounts) === lastAccountsJson) return;
  // A newly logged-in account starts with no memory and no skills; give it the
  // shared ones before it is offered for use.
  syncSharedSetup(accountsStore.dirs);
  broadcastAccounts(accounts);
}

/**
 * Preferences pushed from VS Code settings. Defaults match the contributed
 * defaults, so a daemon that never hears from a client still behaves correctly.
 */
const options = { switchAccountOnLimit: true };

const logins = new LoginManager(
  // Null means "nothing to run"; LoginManager says so rather than spawning a
  // bare 'claude' that fails with ENOENT and no explanation.
  claudeExecutable(),
  path.join(os.homedir(), '.claude-accounts'),
  logLine,
  accountsStore.dirs.claudeDir,
);

/** Last limits seen per account, so the menu can show them all. */
const accountUsage = new AccountUsageStore();

/** Which accounts are known spent, and when we last rotated. */
const rotation: RotationState = { limited: new Map(), unusable: new Set(), lastSwitchAt: 0 };

/** Which account each chat runs on: a limit moves only the chat that met it. */
const chatAccounts = new ChatAccounts({
  accounts: () => accountsStore.list(),
  defaultAccount: () => accountsStore.active,
  ownAccount: (id) => registry.get(id)?.account,
  setOwnAccount(sessionId, configDir, name, reason) {
    const meta = registry.get(sessionId);
    if (!meta || held.has(sessionId)) return; // its holder watches the limits for it
    meta.account = configDir;
    registry.save();
    // Its live query runs as the old account; the next turn starts on the new one.
    // A turn cut off by the move carries on there (one refused for a limit is queued already).
    const session = sessions.get(sessionId);
    session?.parkForAccountSwitch(Date.now() + SWITCH_SETTLE_MS, name, reason);
    session?.disposeActiveQuery();
    broadcastAll({ kind: 'sessions_changed' });
    logLine(`session ${sessionId} moved to account ${name} (${reason})`);
  },
  rotation,
  identityOf: (account) => identityOf(account),
  switchOnLimit: () => options.switchAccountOnLimit,
  settleMs: SWITCH_SETTLE_MS,
});
const accountOf = (sessionId: string): string | null => chatAccounts.of(sessionId);

/** The share of each account kept unused (see reserve.ts). */
const reserves = new ReserveStore();
/** The limits set by a reserve rather than a refusal, so lowering the reserve can lift them. */
const reserveMarks = new Map<string, number>();

/**
 * An account's usage has been read: if it has reached its reserve, keep it
 * aside until the window resets, and move what runs on it to an account with
 * room. With nowhere to go, chats carry on where they are: better a turn on a
 * reserve than no turn at all.
 */
function keepReserve(configDir: string | null): void {
  const key = accountKey(configDir);
  const account = accountsStore.list().find((a) => accountKey(a.configDir) === key);
  if (!account) return;
  const id = identityOf(account);
  const now = Date.now();
  const reserve = reserves.get(key);
  const until = reserveReachedUntil(accountUsage.get(key)?.windows, reserve, now);
  if (until === null) {
    // Lowered or reset: lift the mark this set, never a real refusal.
    const mark = reserveMarks.get(id);
    if (mark !== undefined && rotation.limited.get(id) === mark) rotation.limited.delete(id);
    reserveMarks.delete(id);
    return;
  }
  if ((rotation.limited.get(id) ?? 0) < until) {
    rotation.limited.set(id, until);
    reserveMarks.set(id, until);
    logLine(`account ${account.name} reached its ${reserve}% reserve; kept aside until ${new Date(until).toISOString()}`);
  }
  if (!options.switchAccountOnLimit) return;
  const next = nextUsableAccount(accountsStore.list(), configDir, rotation, now, identityOf);
  if (!next) return;
  const reason = `${reserve}% kept in reserve on ${account.name}`;
  // Chats with an account of their own move one by one.
  for (const meta of registry.list()) {
    if (meta.account !== undefined && accountKey(meta.account) === key) {
      chatAccounts.move(meta.id, next.configDir, reason);
    }
  }
  // The default moves, and the chats following it go with it; chats with their own account stay.
  if (accountKey(accountsStore.active) === key) {
    const accounts = accountsStore.setActive(next.configDir);
    const resumeAt = now + SWITCH_SETTLE_MS;
    for (const [sessionId, session] of sessions) {
      if (registry.get(sessionId)?.account !== undefined) continue;
      session.parkForAccountSwitch(resumeAt, next.name, reason);
      session.disposeActiveQuery();
    }
    broadcastAccounts(accounts);
    broadcastAll({ kind: 'sessions_changed' });
    logLine(`switched to account ${next.name} (${reason})`);
  }
}

/** Activate an account and tear down live queries, as a user switch would. */
function activateAccount(configDir: string | null, reason: string): void {
  const accounts = accountsStore.setActive(configDir);
  // Chosen for every chat: none keeps an account of its own.
  for (const meta of registry.list()) delete meta.account;
  registry.save();
  rotation.lastSwitchAt = Date.now();
  const name = accounts.find((a) => a.active)?.name ?? String(configDir);
  // Every session shares the account, so a rotation cuts off every live turn --
  // not only the one that was refused. Queue the others before disposing them,
  // or they die here with nothing scheduled and wait for someone to notice.
  const resumeAt = Date.now() + SWITCH_SETTLE_MS;
  let carried = 0;
  for (const session of sessions.values()) {
    if (session.parkForAccountSwitch(resumeAt, name, reason)) carried++;
    session.disposeActiveQuery();
  }
  if (carried > 0) logLine(`carrying ${carried} running turn(s) across the switch to ${name}`);
  broadcastAccounts(accounts);
  broadcastAll({ kind: 'sessions_changed' });
  logLine(`switched to account ${name} (${reason})`);
}

// ---------- plan rate limits (account-wide, learned from the live SDK push) -

let usage: UsageSnapshot = { windows: {}, subscriptionType: null, available: true };
/** The limits last reported for each account, by account key. */
const windowsByAccount = new Map<string, RateLimits>();

function broadcastUsage(): void {
  broadcastAll({ kind: 'rateLimits', usage });
}

/** Pull plan usage off a live query; swallows everything (experimental API). */
async function fetchUsageFrom(activeQuery: unknown): Promise<void> {
  const probe = activeQuery as {
    usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET?: () => Promise<unknown>;
  } | null;
  const fetchUsage = probe?.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET;
  if (typeof fetchUsage !== 'function') return;
  try {
    const result = await fetchUsage.call(probe);
    if (result && typeof result === 'object') {
      usage = applyUsageResponse(usage, result as Record<string, unknown>);
      broadcastUsage();
    }
  } catch {
    // no usage is the old behaviour, not a failure
  }
}

// ---------- Codex core wiring (codex-core) ----------------------------------
// What the Codex engine's runner needs beyond the Codex accounts work (which
// owns codexCommand, limits, rotation and models): Claude's MCP servers for
// each thread, and CLAUDE.md/skills linked into every Codex home.

const codexCallbacks = {
  codexMcpServers: (): Record<string, unknown> => {
    const { claudeDir, accountsDir } = accountsStore.dirs;
    return codexMcpServers({ claudeDir, accountsDir, defaultClaudeJson: path.join(path.dirname(claudeDir), '.claude.json') });
  },
};

/** CLAUDE.md and Claude's skills into every Codex home (AGENTS.md, skills/), and one thread store for all of them. */
function syncCodexHomes(claudeDir: string): void {
  try {
    syncCodexSetup({ claudeDir, codexHomes: codexHomes() }, logLine);
    shareCodexThreads(codexSharedHome(), codexHomes(), logLine);
  } catch (err) {
    logLine(`syncing Codex setup failed: ${String(err)}`);
  }
}

// ---------- Gemini (Antigravity) -------------------------------------------

const geminiAccountsStore = new GeminiAccountsStore();
const geminiUsage = new GeminiUsageStore();
const gemini = new GeminiState(
  () => agyBinary(),
  undefined,
  (configDir) => geminiAccountEmail(configDir, geminiAccountsStore.dirs.geminiDir),
);
const geminiLogins = new GeminiLogins(() => agyBinary(), logLine, undefined, geminiAccountsStore.dirs);

const geminiIdentityOf: IdentityOf<GeminiAccountInfo> = (account) =>
  geminiAccountIdentity(account.configDir, geminiAccountsStore.dirs.geminiDir) ?? accountKey(account.configDir);

let lastGeminiAccountsJson = '';

function geminiAccountsWithUsage(accounts: GeminiAccountInfo[] = geminiAccountsStore.list()): GeminiAccountInfo[] {
  return withLoginExpiry(accounts, { limited: new Map(), unusable: geminiRotation.unusable, lastSwitchAt: 0 }, geminiIdentityOf).map(
    (account) => ({
      ...account,
      lastUsage: geminiUsage.get(accountKey(account.configDir)) ?? null,
    }),
  );
}

function broadcastGeminiAccounts(accounts: GeminiAccountInfo[] = geminiAccountsStore.list()): void {
  const withUsage = geminiAccountsWithUsage(accounts);
  lastGeminiAccountsJson = JSON.stringify(withUsage);
  broadcastAll({ kind: 'geminiAccounts', accounts: withUsage });
}

const geminiRotation = new GeminiRotation({
  accounts: () => geminiAccountsWithUsage(),
  defaultAccount: () => geminiAccountsStore.active,
  ownAccount: (id) => registry.get(id)?.geminiAccount,
  setOwnAccount(sessionId, configDir, name, reason) {
    const meta = registry.get(sessionId);
    if (!meta) return;
    meta.geminiAccount = configDir;
    registry.save();
    const session = sessions.get(sessionId);
    session?.parkForAccountSwitch(Date.now() + SWITCH_SETTLE_MS, name, reason, 'gemini');
    session?.disposeGemini();
    broadcastAll({ kind: 'sessions_changed' });
    logLine(`session ${sessionId} moved to Gemini account ${name} (${reason})`);
  },
  identityOf: geminiIdentityOf,
  switchOnLimit: () => options.switchAccountOnLimit,
  settleMs: SWITCH_SETTLE_MS,
});
const geminiAccountOf = (sessionId: string): string | null => geminiRotation.of(sessionId);

function activateGeminiAccount(configDir: string | null, reason: string): GeminiAccountInfo[] {
  const accounts = geminiAccountsStore.setActive(configDir);
  for (const meta of registry.list()) delete meta.geminiAccount;
  registry.save();
  geminiRotation.noteGlobalSwitch();
  const name = accounts.find((a) => a.active)?.name ?? String(configDir);
  const resumeAt = Date.now() + SWITCH_SETTLE_MS;
  let carried = 0;
  for (const session of sessions.values()) {
    if (session.parkForAccountSwitch(resumeAt, name, reason, 'gemini')) carried++;
    session.disposeGemini();
  }
  if (carried > 0) logLine(`carrying ${carried} running Gemini turn(s) across the switch to ${name}`);
  const enriched = geminiAccountsWithUsage(accounts);
  lastGeminiAccountsJson = JSON.stringify(enriched);
  broadcastAll({ kind: 'geminiAccounts', accounts: enriched });
  broadcastAll({ kind: 'sessions_changed' });
  logLine(`switched Gemini to account ${name} (${reason})`);
  return enriched;
}

async function readGeminiAccountUsage(configDir: string | null, force = false): Promise<GeminiStatus> {
  const status = await gemini.readFor(configDir, force);
  if (status.installed && status.signedIn) {
    const at = status.at ?? Date.now();
    geminiUsage.record(accountKey(configDir), status.quotas, at);
    const id = geminiAccountIdentity(configDir, geminiAccountsStore.dirs.geminiDir) ?? accountKey(configDir);
    geminiRotation.noteFreshUsage(id, status.quotas, at);
  }
  return status;
}

const GEMINI_TURN_REFRESH_MIN_MS = 60_000;

async function readAllGeminiUsage(force = false): Promise<void> {
  const accounts = geminiAccountsStore.list().filter((a) => a.signedIn);
  if (accounts.length === 0) {
    // Still probe the default directory once so `geminiStatus` knows whether `agy` is installed.
    await gemini.readFor(geminiAccountsStore.active, force);
    return;
  }
  // Active account first, then the rest (skipping duplicate Google emails).
  const ordered = [...accounts.filter((a) => a.active), ...accounts.filter((a) => !a.active)];
  const seen = new Set<string>();
  let changed = false;
  for (const account of ordered) {
    const id = geminiIdentityOf(account);
    if (seen.has(id)) continue;
    seen.add(id);
    const status = await gemini.readFor(account.configDir, force);
    if (status.installed && status.signedIn) {
      const at = status.at ?? Date.now();
      if (geminiUsage.record(accountKey(account.configDir), status.quotas, at)) changed = true;
      geminiRotation.noteFreshUsage(id, status.quotas, at);
    }
  }
  if (changed) broadcastGeminiAccounts();
}

function pollGeminiAccounts(): void {
  const { geminiDir, accountsDir } = geminiAccountsStore.dirs;
  shareGeminiConfig(geminiDir, accountsDir, logLine);
  const accounts = geminiAccountsWithUsage();
  if (JSON.stringify(accounts) === lastGeminiAccountsJson) return;
  lastGeminiAccountsJson = JSON.stringify(accounts);
  broadcastAll({ kind: 'geminiAccounts', accounts });
  if (accounts.some((a) => a.signedIn && !a.lastUsage)) void readAllGeminiUsage();
}

function activeGeminiStatusAccount(): string | null {
  const list = geminiAccountsStore.list();
  const active = list.find((a) => a.active);
  if (active?.signedIn) return active.configDir;
  return list.find((a) => a.signedIn)?.configDir ?? geminiAccountsStore.active;
}

// ---------- Codex (OpenAI, ChatGPT sign-in) --------------------------------

const codex = new CodexState(
  () => codexBinary(),
  (configDir) => codexAccountsStore.homeOf(configDir),
);
/** What the last reading of an account said, once Codex was there to ask. */
const codexKnown: CodexKnown = (configDir) => {
  const st = codex.cachedFor(configDir);
  return st && st.installed && st.at !== null ? st : null;
};
const codexAccountsStore = new CodexAccountsStore({ known: codexKnown });
const codexUsage = new CodexUsageStore();
const codexReserves = new ReserveStore(path.join(baseDir, 'codex-account-reserve.json'));
const codexInstaller = new CodexInstaller(() => codexBinary(), codexInstallDir(), undefined, logLine);
const codexIdentityOf: IdentityOf<CodexAccountInfo> = codexAccountsStore.identityOf;

/**
 * Codex is installed on first use (a Codex chat, its models, or a sign-in),
 * so no app needs an install button. Once there, every home is read and
 * clients told. Concurrent callers share one install.
 */
function ensureCodexInstalled(): Promise<void> {
  if (codex.installed) return Promise.resolve();
  return codexInstaller.ensure().then(async () => {
    codex.forget();
    await readAllCodexUsage(true);
    broadcastCodexAccounts();
  });
}

/** The same, for callers that cannot wait: the failure is logged, never thrown. */
function startCodexInstall(): void {
  void ensureCodexInstalled().catch((err) => logLine(`codex install failed: ${err instanceof Error ? err.message : String(err)}`));
}

let lastCodexAccountsJson = '';

/** The account list as clients see it: each one's last limits, reserve and expiry attached. */
function codexAccountsWithUsage(accounts: CodexAccountInfo[] = codexAccountsStore.list()): CodexAccountInfo[] {
  return withLoginExpiry(accounts, codexRotation.state, codexIdentityOf).map((account) => ({
    ...account,
    lastUsage: codexUsage.get(accountKey(account.configDir)) ?? null,
    reservePercent: codexReserves.get(accountKey(account.configDir)),
  }));
}

function broadcastCodexAccounts(): CodexAccountInfo[] {
  const withUsage = codexAccountsWithUsage();
  lastCodexAccountsJson = JSON.stringify(withUsage);
  broadcastAll({ kind: 'codexAccounts', accounts: withUsage });
  return withUsage;
}

/** Stop a chat's live Codex process (the core's runner), so its next turn starts on the new account. */
function disposeCodex(session: DaemonSession | undefined): void {
  (session as unknown as { disposeCodex?: () => void } | undefined)?.disposeCodex?.();
}

const codexRotation = new CodexRotation({
  accounts: () => codexAccountsWithUsage(),
  defaultAccount: () => codexAccountsStore.active,
  ownAccount: (id) => registry.get(id)?.codexAccount,
  setOwnAccount(sessionId, configDir, name, reason) {
    const meta = registry.get(sessionId);
    if (!meta || held.has(sessionId)) return;
    meta.codexAccount = configDir;
    registry.save();
    const session = sessions.get(sessionId);
    session?.parkForAccountSwitch(Date.now() + SWITCH_SETTLE_MS, name, reason, 'codex');
    disposeCodex(session);
    broadcastAll({ kind: 'sessions_changed' });
    logLine(`session ${sessionId} moved to Codex account ${name} (${reason})`);
  },
  setDefault(configDir, name, reason) {
    codexAccountsStore.setActive(configDir);
    const resumeAt = Date.now() + SWITCH_SETTLE_MS;
    for (const [sessionId, session] of sessions) {
      if (registry.get(sessionId)?.codexAccount !== undefined) continue;
      session.parkForAccountSwitch(resumeAt, name, reason, 'codex');
      disposeCodex(session);
    }
    broadcastCodexAccounts();
    broadcastAll({ kind: 'sessions_changed' });
    logLine(`switched Codex to account ${name} (${reason})`);
  },
  chatsOwning: (configDir) =>
    registry
      .list()
      .filter((m) => m.codexAccount !== undefined && accountKey(m.codexAccount) === accountKey(configDir))
      .map((m) => m.id),
  identityOf: codexIdentityOf,
  switchOnLimit: () => options.switchAccountOnLimit,
  settleMs: SWITCH_SETTLE_MS,
  log: logLine,
});
const codexAccountOf = (sessionId: string): string | null => codexRotation.of(sessionId);

function activateCodexAccount(configDir: string | null, reason: string): CodexAccountInfo[] {
  codexAccountsStore.setActive(configDir);
  // Chosen for every chat: none keeps an account of its own.
  for (const meta of registry.list()) delete meta.codexAccount;
  registry.save();
  codexRotation.noteGlobalSwitch();
  const name = codexAccountsStore.list().find((a) => a.active)?.name ?? String(configDir);
  const resumeAt = Date.now() + SWITCH_SETTLE_MS;
  let carried = 0;
  for (const session of sessions.values()) {
    if (session.parkForAccountSwitch(resumeAt, name, reason, 'codex')) carried++;
    disposeCodex(session);
  }
  if (carried > 0) logLine(`carrying ${carried} running Codex turn(s) across the switch to ${name}`);
  const enriched = broadcastCodexAccounts();
  broadcastAll({ kind: 'sessions_changed' });
  logLine(`switched Codex to account ${name} (${reason})`);
  return enriched;
}

function requireCodexAccount(configDir: string | null): void {
  if (!codexAccountsStore.list().some((a) => accountKey(a.configDir) === accountKey(configDir))) {
    throw new Error('No such Codex account');
  }
}

/** Read one account (app-server), record its limits, and apply its reserve. */
async function readCodexAccountUsage(configDir: string | null, force = false): Promise<CodexStatus> {
  const status = await codex.readFor(configDir, force);
  if (status.installed && status.signedIn && status.at !== null) {
    const key = accountKey(configDir);
    codexUsage.record(key, status.limits, status.at);
    const account = codexAccountsStore.list().find((a) => accountKey(a.configDir) === key);
    const id = account ? codexIdentityOf(account) : key;
    codexRotation.noteFreshUsage(id, status.limits, status.at, codexReserves.get(key));
    codexRotation.keepReserve(configDir);
  }
  return status;
}

const CODEX_TURN_REFRESH_MIN_MS = 60_000;

/** Read every Codex home, signed in or not, so a login made outside (codex login) is found. */
async function readAllCodexUsage(force = false): Promise<void> {
  if (!codex.installed) return;
  const before = JSON.stringify(codexAccountsWithUsage());
  const dirs: Array<string | null> = [codexAccountsStore.active, null, ...codexAccountDirs(codexAccountsStore.dirs.accountsDir)];
  const seen = new Set<string>();
  for (const dir of dirs) {
    const key = accountKey(dir);
    if (seen.has(key)) continue;
    seen.add(key);
    // A named folder with no login and nothing known is mid sign-in or empty: no process for it.
    if (dir !== null && !hasCodexCredentials(dir) && !codexKnown(dir)?.signedIn) continue;
    await readCodexAccountUsage(dir, force).catch(() => undefined);
  }
  if (JSON.stringify(codexAccountsWithUsage()) !== before) broadcastCodexAccounts();
}

/** auth.json's mtime per home, last seen: a login (or logout) made with the CLI shows up within one poll. */
const codexAuthSeen = new Map<string, number>();

function noticeCodexLogins(): void {
  if (!codex.installed) return;
  for (const dir of [null, ...codexAccountDirs(codexAccountsStore.dirs.accountsDir)]) {
    const key = accountKey(dir);
    let mtime = 0;
    try {
      mtime = fs.statSync(path.join(codexAccountsStore.homeOf(dir), 'auth.json')).mtimeMs;
    } catch {
      // no login file
    }
    const seen = codexAuthSeen.get(key);
    codexAuthSeen.set(key, mtime);
    if (seen === undefined || seen === mtime) continue;
    void readCodexAccountUsage(dir, true)
      .then((st) => {
        if (st.signedIn) {
          const account = codexAccountsStore.list().find((a) => accountKey(a.configDir) === key);
          codexRotation.clearAccountFailure(account ? codexIdentityOf(account) : key);
        }
        broadcastCodexAccounts();
      })
      .catch(() => undefined);
  }
}

function pollCodexAccounts(): void {
  noticeCodexLogins();
  const accounts = codexAccountsWithUsage();
  if (JSON.stringify(accounts) === lastCodexAccountsJson) return;
  lastCodexAccountsJson = JSON.stringify(accounts);
  broadcastAll({ kind: 'codexAccounts', accounts });
  if (accounts.some((a) => a.signedIn && !a.lastUsage)) void readAllCodexUsage();
}

/** The account `codexStatus` answers for: the active one if signed in, else any signed-in one. */
function activeCodexStatusAccount(): string | null {
  const list = codexAccountsStore.list();
  const active = list.find((a) => a.active);
  if (active?.signedIn) return active.configDir;
  return list.find((a) => a.signedIn)?.configDir ?? codexAccountsStore.active;
}

const codexLogins = new CodexLogins(
  () => codexBinary(),
  codexAccountsStore.dirs,
  ({ configDir, success }) => {
    if (!success) return;
    void (async () => {
      codex.forget(configDir);
      const status = await readCodexAccountUsage(configDir, true);
      const repaired = codexAccountsStore.list().find((a) => accountKey(a.configDir) === accountKey(configDir));
      codexRotation.clearAccountFailure(repaired ? codexIdentityOf(repaired) : accountKey(configDir));
      if (status.signedIn && shouldActivateAfterSignIn(codexAccountsWithUsage(), configDir)) activateCodexAccount(configDir, 'signed in');
      else broadcastCodexAccounts();
      if (!codex.cachedModels.length) void codex.listModels(configDir).catch(() => undefined);
    })().catch((err) => logLine(`codex sign-in follow-up failed: ${String(err)}`));
  },
  logLine,
);

let boardMcpPort: number | null = null;

/** The owner's Mac, when its app is connected (see macBridge.ts). */
const macBridge = new MacBridge<Client>({
  send: (client, message) => client.send(message),
  title: (sessionId) => registry.get(sessionId)?.title || 'A chat',
  log: logLine,
});
/** Calls to the owner's Mac that chats are waiting on, by chat. */
const macWaits = new Map<string, number>();
const macUse = (sessionId: string): MacUse => async (tool, args, signal) => {
  macWaits.set(sessionId, (macWaits.get(sessionId) ?? 0) + 1);
  try {
    return await macBridge.use(sessionId, tool, args, signal);
  } finally {
    // Once the engine has the answer.
    setTimeout(() => macWaits.set(sessionId, (macWaits.get(sessionId) ?? 1) - 1), 100);
  }
};

function boardAccess(sessionId: string): BoardAccess {
  return {
    read: () => boards.get(sessionId),
    update: (update) => boards.update(sessionId, update, getSession(sessionId).eventCount),
    differences: (board) => differences(board, runningIn(sessionId)),
    assign: (places) => {
      assignWork(boards.get(sessionId), getSession(sessionId).liveAgents, places);
      activityChanged(sessionId);
    },
  };
}

/** Engines run apart from this process, so that they outlive it (CLAUDE_PERSIST_KEEPER=0 turns that off). Windows has no sockets of the kind this needs. */
const engines = socketIsFile && process.env.CLAUDE_PERSIST_KEEPER !== '0' ? new Engines(enginesDir, logLine) : null;

const callbacks = {
  ...codexCallbacks, // codex-core
  ...(engines ? { startEngine: engines.start.bind(engines), joinEngine: engines.join.bind(engines) } : {}),
  busyElsewhere: (sessionId: string): boolean => (macWaits.get(sessionId) ?? 0) > 0,
  onModels(models: unknown[]): void {
    cacheModels(models);
  },
  geminiMcpConfig: (): string => path.join(path.dirname(accountsStore.dirs.claudeDir), '.gemini', 'config', 'mcp_config.json'),
  geminiCommand: (sessionId?: string) => agyAcpCommand(sessionId ? geminiAccountOf(sessionId) : geminiAccountsStore.active),
  geminiAvailable: (): boolean => geminiAccountsStore.list().some((a) => a.signedIn) || gemini.available,
  geminiQuotaBack(model?: string, sessionId?: string): number | null {
    const dir = sessionId ? geminiAccountOf(sessionId) : geminiAccountsStore.active;
    void readGeminiAccountUsage(dir, true)
      .then((st) => {
        if (st.signedIn) broadcastGeminiAccounts();
      })
      .catch(() => undefined);
    const quotas = gemini.cachedFor(dir)?.quotas ?? geminiUsage.get(accountKey(dir))?.quotas ?? [];
    return geminiQuotaBack(quotas, Date.now(), model);
  },
  onGeminiLimited(ownResetAt: number, sessionId: string, model?: string) {
    const plan = geminiRotation.limited(sessionId, ownResetAt, model);
    if (!plan.switchedTo) {
      logLine(`Gemini limit handling for session ${sessionId}: ${plan.why}; retry at ${new Date(plan.retryAt).toISOString()}`);
    }
    return plan;
  },
  onGeminiAuthFailure(sessionId: string, model?: string) {
    const moved = geminiRotation.loginFailed(sessionId, model);
    if (!moved.switchedTo) logLine(`no Gemini account left with a working login for session ${sessionId}`);
    broadcastGeminiAccounts();
    return moved;
  },
  beforeGeminiRetry(sessionId: string, model?: string): string | null {
    return geminiRotation.beforeRetry(sessionId, model);
  },
  onGeminiTurnFinished(sessionId: string): void {
    const dir = geminiAccountOf(sessionId);
    const cached = geminiUsage.get(accountKey(dir));
    if (cached && Date.now() - cached.at < GEMINI_TURN_REFRESH_MIN_MS) return;
    void readGeminiAccountUsage(dir, true)
      .then((st) => {
        if (st.signedIn) broadcastGeminiAccounts();
      })
      .catch(() => undefined);
  },
  geminiModels: (): EngineModel[] => gemini.cachedModels,
  titleConfigDir(sessionId: string): string | null | undefined {
    // A chat on Gemini or Codex is named by Claude's titler too, on an account with room: its own first.
    const now = Date.now();
    const hasRoom = (a: AccountInfo): boolean =>
      accountSignedIn(a.configDir, accountsStore.dirs.claudeDir) && !rotation.unusable.has(identityOf(a)) && (rotation.limited.get(identityOf(a)) ?? 0) <= now;
    const accounts = accountsStore.list();
    const own = accounts.find((a) => accountKey(a.configDir) === accountKey(accountOf(sessionId)));
    const pick = own && hasRoom(own) ? own : accounts.find(hasRoom);
    return pick ? pick.configDir : undefined;
  },
  claudeHasRoom(): boolean {
    const now = Date.now();
    return accountsStore.list().some((a) => {
      if (!accountSignedIn(a.configDir, accountsStore.dirs.claudeDir) || rotation.unusable.has(identityOf(a))) return false;
      return (rotation.limited.get(identityOf(a)) ?? 0) <= now;
    });
  },
  onGeminiModels(models: EngineModel[]): void {
    gemini.rememberModels(models);
  },
  /** How to start `codex app-server` for this chat's account (CODEX_HOME set); null when Codex is not installed. */
  codexCommand(sessionId?: string): CodexCommand | null {
    const cmd = codexAppServerCommand(codexAccountsStore.homeOf(sessionId ? codexAccountOf(sessionId) : codexAccountsStore.active));
    // Not there yet: start installing, so the turn's retry (or ensureCodex) finds it.
    if (!cmd) startCodexInstall();
    // An app-server reads AGENTS.md as it starts: one written from Claude's rules is brought up to date first.
    else if (cmd.env.CODEX_HOME) {
      try {
        syncCodexSetup({ claudeDir: accountsStore.dirs.claudeDir, codexHomes: [cmd.env.CODEX_HOME] }, logLine);
      } catch (err) {
        logLine(`syncing Codex setup failed: ${String(err)}`);
      }
    }
    return cmd;
  },
  /** Install Codex if it is missing; resolves once `codexCommand` can answer. A Codex turn awaits this before spawning. */
  ensureCodex: (): Promise<void> => ensureCodexInstalled(),
  /** Codex is installed and some account is signed in. */
  codexAvailable: (): boolean => codex.installed && codexAccountsStore.list().some((a) => a.signedIn),
  /** When this chat's used-up Codex limit comes back (epoch ms), as last read; null when unknown. */
  codexQuotaBack(sessionId?: string): number | null {
    const dir = sessionId ? codexAccountOf(sessionId) : codexAccountsStore.active;
    void readCodexAccountUsage(dir, true)
      .then((st) => {
        if (st.signedIn) broadcastCodexAccounts();
      })
      .catch(() => undefined);
    const limits = codex.cachedFor(dir)?.limits ?? codexUsage.get(accountKey(dir))?.limits ?? [];
    return codexLimitBack(limits, Date.now());
  },
  onCodexLimited(ownResetAt: number, sessionId: string, _model?: string) {
    const plan = codexRotation.limited(sessionId, ownResetAt);
    if (!plan.switchedTo) {
      logLine(`Codex limit handling for session ${sessionId}: ${plan.why}; retry at ${new Date(plan.retryAt).toISOString()}`);
    }
    broadcastCodexAccounts();
    return plan;
  },
  onCodexAuthFailure(sessionId: string, _model?: string) {
    const moved = codexRotation.loginFailed(sessionId);
    if (!moved.switchedTo) logLine(`no Codex account left with a working login for session ${sessionId}`);
    broadcastCodexAccounts();
    return moved;
  },
  beforeCodexRetry(sessionId: string, _model?: string): string | null {
    return codexRotation.beforeRetry(sessionId);
  },
  onCodexTurnFinished(sessionId: string): void {
    const dir = codexAccountOf(sessionId);
    const cached = codexUsage.get(accountKey(dir));
    if (cached && Date.now() - cached.at < CODEX_TURN_REFRESH_MIN_MS) return;
    void readCodexAccountUsage(dir, true)
      .then((st) => {
        if (st.signedIn) broadcastCodexAccounts();
      })
      .catch(() => undefined);
  },
  /**
   * Codex pushed `account/rateLimits/updated` during a turn: the freshest
   * reading of this chat's account there is, at no cost.
   */
  onCodexRateLimits(sessionId: string, rateLimits: unknown): void {
    const limits = codexLimitsFrom(rateLimits);
    if (!limits.length) return;
    const dir = codexAccountOf(sessionId);
    const key = accountKey(dir);
    const at = Date.now();
    const changed = codexUsage.record(key, limits, at);
    const account = codexAccountsStore.list().find((a) => accountKey(a.configDir) === key);
    codexRotation.noteFreshUsage(account ? codexIdentityOf(account) : key, limits, at, codexReserves.get(key));
    codexRotation.keepReserve(dir);
    if (changed) broadcastCodexAccounts();
  },
  codexModels: (): EngineModel[] => codex.cachedModels,
  onCodexModels(models: EngineModel[]): void {
    codex.rememberModels(models);
  },
  onRateLimit(info: Record<string, unknown>, sessionId?: string): void {
    // Each chat reports the limits of the account it runs on.
    const key = accountKey(sessionId ? accountOf(sessionId) : accountsStore.active);
    const before = windowsByAccount.get(key) ?? {};
    const windows = applyRateLimitEvent(before, info);
    if (windows === before) return; // a kind we don't model
    windowsByAccount.set(key, windows);
    if (accountUsage.record(key, windows)) broadcastAccounts(accountsStore.list());
    keepReserve(key === '' ? null : key);
    if (key !== accountKey(accountsStore.active)) return;
    usage = { ...usage, windows };
    broadcastUsage();
  },
  accountFor: accountOf,
  onUsage(raw: Record<string, unknown>): void {
    usage = applyUsageResponse(usage, raw);
    broadcastUsage();
  },
  onEvent(sessionId: string, event: PersistedEvent): void {
    if (holding) {
      // The newer daemon notifies and lists; it has to know the chat's state, and find its replies, by the time it hears of this.
      const said = talks.add(sessionId, event);
      if (event.event.type === 'status') {
        holding.flush();
        activityChanged(sessionId);
      }
      broadcast(sessionId, { kind: 'event', sessionId, event });
      if (said) sendTalk(sessionId, said === 'asked' ? undefined : said);
      return;
    }
    broadcast(sessionId, { kind: 'event', sessionId, event });
    void push.onEvent(sessionId, registry.get(sessionId)?.title ?? '', event);
    // Status flips (idle/running/error) should update every client's session
    // list, not just subscribers of this session — e.g. the sidebar tree.
    if (event.event.type === 'status') {
      broadcastAll({ kind: 'sessions_changed' });
      activityChanged(sessionId);
    }
    const said = talks.add(sessionId, event);
    if (said) sendTalk(sessionId, said === 'asked' ? undefined : said);
    hands?.onEvent(sessionId, event);
  },
  onActivity: activityChanged,
  onDelta(sessionId: string, text: string): void {
    broadcast(sessionId, { kind: 'delta', sessionId, text });
  },
  onThinkingDelta(sessionId: string, text: string): void {
    broadcast(sessionId, { kind: 'thinking_delta', sessionId, text });
  },
  onAgents(sessionId: string, agents: Array<{ id: string; description: string }>): void {
    broadcast(sessionId, { kind: 'agents', sessionId, agents });
  },
  boardOptions(sessionId: string) {
    const board = boardTool?.boardOptions(boardAccess(sessionId));
    const mac = macTool?.macOptions(macUse(sessionId));
    if (!board || !mac) return board ?? mac;
    return {
      mcpServers: { ...board.mcpServers, ...mac.mcpServers },
      hooks: { ...board.hooks, PreToolUse: [...(board.hooks?.PreToolUse ?? []), ...(mac.hooks.PreToolUse ?? [])] },
    };
  },
  macMcpUrl(sessionId: string): string | undefined {
    return boardMcpPort !== null ? `http://127.0.0.1:${boardMcpPort}/mcp/mac/${encodeURIComponent(sessionId)}` : undefined;
  },
  boardMcpUrl(sessionId: string): string | undefined {
    return boardMcpPort !== null ? `http://127.0.0.1:${boardMcpPort}/mcp/taskboard/${encodeURIComponent(sessionId)}` : undefined;
  },
  onMetaChanged(): void {
    registry.save();
  },
  onTokens(sessionId: string, usage: Record<string, unknown>, messageId?: string): void {
    if (holding) return holding.push({ kind: 'held_tokens', sessionId, usage, messageId });
    tokenMeter.record(sessionId, usage, messageId);
  },
  /**
   * A session named itself. Unlike onMetaChanged this has to reach the windows:
   * the name is on a tab and in a tree, and nothing else will tell them.
   */
  /** The other tabs on this project, newest first, so a name can differ from them. */
  siblingTitles(sessionId: string, cwd: string): string[] {
    return registry
      .list()
      .filter((s) => s.id !== sessionId && s.cwd === cwd)
      .sort((a, b) => b.lastActivityAt - a.lastActivityAt)
      .slice(0, 12)
      .map((s) => s.title);
  },

  onRetitled(): void {
    registry.save();
    broadcastAll({ kind: 'sessions_changed' });
  },
  rateLimitWindows(sessionId?: string): RateLimits {
    if (!sessionId) return usage.windows;
    return windowsByAccount.get(accountKey(accountOf(sessionId))) ?? {};
  },
  /**
   * The active account was refused. Record it, move to one with room if that is
   * enabled and one exists, and say when the session should try again.
   */
  /**
   * A login that has stopped working, rather than a quota that has run out.
   *
   * Rotation had no way to know a token was dead until a turn failed on it, so
   * an expired account cost a turn and left the user to notice. Marking it
   * unusable and moving on costs nothing: there is nothing to wait for, since
   * unlike a limit a dead token does not come back on its own.
   *
   * @returns the account moved to, or null when there is nowhere left to go.
   */
  /**
   * What the status page says is wrong, for a turn parked on an overload.
   *
   * The only outbound request this daemon makes that is not to Claude itself,
   * and it is made solely while a turn is already waiting: never on a healthy
   * session, never on a schedule of its own.
   */
  fetchOpenIncidents(): Promise<StatusIncident[] | null> {
    return fetchOpenIncidents();
  },

  onAuthFailure(sessionId?: string): { retryAt: number; switchedTo: string | null } {
    if (sessionId) {
      const moved = chatAccounts.loginFailed(sessionId);
      if (!moved.switchedTo) logLine(`no account left with a working login for session ${sessionId}`);
      return moved;
    }
    const now = Date.now();
    const current = sessionId ? accountOf(sessionId) : accountsStore.active;
    const currentAccount = accountsStore.list().find((a) => accountKey(a.configDir) === accountKey(current));
    const key = currentAccount ? identityOf(currentAccount) : accountKey(current);
    rotation.unusable.add(key);
    logLine(`account ${currentAccount?.name ?? key} cannot authenticate; marking it unusable`);
    if (!options.switchAccountOnLimit) return { retryAt: 0, switchedTo: null };
    const next = nextUsableAccount(accountsStore.list(), current, rotation, now, identityOf);
    if (!next) {
      logLine('no account left with a working login');
      return { retryAt: 0, switchedTo: null };
    }
    activateAccount(next.configDir, 'login expired on the previous account');
    return { retryAt: now + SWITCH_SETTLE_MS, switchedTo: next.name };
  },

  onLimited(ownResetAt: number, sessionId?: string): { retryAt: number; switchedTo: string | null; why: string } {
    if (sessionId) {
      const plan = chatAccounts.limited(sessionId, ownResetAt);
      if (!plan.switchedTo) logLine(`limit handling for session ${sessionId}: ${plan.why}; retry at ${new Date(plan.retryAt).toISOString()}`);
      return plan;
    }
    const now = Date.now();
    const current = sessionId ? accountOf(sessionId) : accountsStore.active;
    // Key by identity: two directories logged into the same account share one
    // quota, so refusing one means the other is spent too.
    const currentAccount = accountsStore.list().find((a) => accountKey(a.configDir) === accountKey(current));
    rotation.limited.set(
      currentAccount ? identityOf(currentAccount) : accountKey(current),
      ownResetAt,
    );
    const plan = planAfterLimit({
      accounts: accountsStore.list(),
      current,
      state: rotation,
      now,
      ownResetAt,
      enabled: options.switchAccountOnLimit,
      identityOf,
    });
    if (plan.switchTo) {
      activateAccount(plan.switchTo.configDir, 'rate limit on the previous account');
      return { retryAt: plan.retryAt, switchedTo: plan.switchTo.name, why: plan.why };
    }
    // Name the accounts considered, so "every account" can be checked rather
    // than taken on trust.
    const groups = new Set(accountsStore.list().map((a) => identityOf(a)));
    logLine(
      `limit handling: ${plan.why}; ${groups.size} distinct account(s), ` +
        `${rotation.limited.size} marked limited; retry at ${new Date(plan.retryAt).toISOString()}`,
    );
    return { retryAt: plan.retryAt, switchedTo: null, why: plan.why };
  },
  /**
   * A queued retry is about to fire. Decided here rather than at park time so we
   * land on the account whose limit has actually ended.
   */
  beforeRetry(sessionId?: string): string | null {
    if (sessionId) return chatAccounts.beforeRetry(sessionId);
    const now = Date.now();
    for (const [key, until] of rotation.limited) if (until <= now) rotation.limited.delete(key);
    const target = accountForRetry(
      accountsStore.list(),
      sessionId ? accountOf(sessionId) : accountsStore.active,
      rotation,
      now,
      options.switchAccountOnLimit,
      identityOf,
    );
    if (!target) return null;
    activateAccount(target.configDir, 'its limit has ended');
    return target.name;
  },
  log(message: string): void {
    logLine(message);
  },
};

function getSession(id: string): DaemonSession {
  // Open in two places it would be written twice over.
  if (held.has(id)) throw new Error('This chat is still being finished by the version of the server before this one');
  if (arriving.has(id)) throw new Error('The server is taking this chat up again. Try again in a moment.');
  let session = sessions.get(id);
  if (!session) {
    // What has gone to the newer daemon is opened there, and only there.
    if (holding) throw new Error(MOVED);
    const meta = registry.get(id);
    if (!meta) throw new Error(`Unknown session: ${id}`);
    session = new DaemonSession(meta, callbacks);
    sessions.set(id, session);
  }
  return session;
}

function sessionInfo(id: string): SessionInfo {
  const elsewhere = held.get(id);
  if (elsewhere) return elsewhere.info as unknown as SessionInfo;
  const meta = registry.get(id)!;
  const live = sessions.get(id);
  const dir = accountOf(id);
  const account = accountsStore.list().find((a) => accountKey(a.configDir) === accountKey(dir));
  const geminiDir = geminiAccountOf(id);
  const geminiAccount = geminiAccountsStore.list().find((a) => accountKey(a.configDir) === accountKey(geminiDir));
  const codexDir = codexAccountOf(id);
  const codexAccount = codexAccountsStore.list().find((a) => accountKey(a.configDir) === accountKey(codexDir));
  const onGemini = meta.engine === 'gemini';
  const onCodex = meta.engine === 'codex'; // codex-core
  // On Gemini, `model`, `activeModel` and `effort` are Gemini's: legacy flat ids split cleanly.
  const splitGemini = onGemini && meta.geminiModel ? splitGeminiModelId(meta.geminiModel) : undefined;
  const model = onCodex ? meta.codexModel : onGemini ? splitGemini?.model : meta.model;
  const activeModel = onCodex ? live?.codexActiveModel : onGemini ? live?.geminiActiveModel : meta.activeModel;
  const effort = onCodex ? (meta.codexEffort ?? live?.codexActiveEffort) : onGemini ? (meta.geminiEffort ?? splitGemini?.effort) : meta.effort;
  return {
    id: meta.id,
    title: meta.title,
    cwd: meta.cwd,
    engine: meta.engine ?? 'claude',
    ...(account ? { account: account.name, accountDir: account.configDir } : {}),
    ...(geminiAccount ? { geminiAccount: geminiAccount.name, geminiAccountDir: geminiAccount.configDir } : {}),
    ...(codexAccount ? { codexAccount: codexAccount.name, codexAccountDir: codexAccount.configDir } : {}),
    status: live?.status ?? 'idle',
    permissionMode: meta.permissionMode ?? 'default',
    ...(meta.autoApprove ? { autoApprove: true } : {}),
    ...(model ? { model } : {}),
    ...(activeModel ? { activeModel } : {}),
    ...(effort ? { effort } : {}),
    createdAt: meta.createdAt,
    lastActivityAt: meta.lastActivityAt,
    eventCount: live?.eventCount ?? 0,
    ...(live?.retryAt ? { retryAt: live.retryAt } : {}),
    // Agents still working after the main agent's turn: `status` says idle then.
    ...(live && live.activity.agents > 0 ? { busy: true } : {}),
  };
}

const statsSampler = new StatsSampler();
/** Tokens through Claude across every chat, for the phone's top bar and Server tab. */
const tokenMeter = new TokenMeter();
const processSampler = new ProcessSampler();

const FEED_PER_SESSION = 80;

/**
 * The newest feed-worthy events across recently active chats, newest first.
 *
 * Only recently active sessions are opened: constructing one reads its log,
 * and opening every session ever made to show the last few hours would make
 * the first feed request the slowest thing the daemon does.
 */
function recentFeed(limit = 200): Array<{ sessionId: string; title: string; event: unknown }> {
  const metas = registry
    .list()
    .sort((a, b) => (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0))
    .slice(0, FEED_SESSIONS);
  const out: Array<{ sessionId: string; title: string; event: { ts: number; seq: number; event: { type: string } } }> = [];
  for (const meta of metas) {
    const recent = (): PersistedEvent[] => {
      const session = getSession(meta.id);
      return session.eventsSince(Math.max(0, session.eventCount - 400), 400).events;
    };
    const events = held.has(meta.id) ? loadTailAndCount(allLogFiles(meta.id), 400).tail : recent();
    const kept = events.filter((e) => FEED_EVENT_TYPES.has(e.event.type)).slice(-FEED_PER_SESSION);
    for (const event of kept) out.push({ sessionId: meta.id, title: meta.title, event });
  }
  out.sort((a, b) => b.event.ts - a.event.ts);
  return out.slice(0, Math.max(1, Math.min(1000, limit)));
}

/**
 * One MCP action on a Claude chat's live query. Rows come back as the panel;
 * anything else (a sign-in address) as it is. Logged without the callback
 * URL, which carries a one-time code.
 */
async function mcpAction<T>(
  sessionId: string,
  what: string,
  act: (q: import('./mcpPanel.js').McpControl) => Promise<T>,
): Promise<T | import('@claude-persist/shared').McpPanel> {
  const { q } = getSession(sessionId).mcpControl();
  logLine(`session ${sessionId}: mcp ${what}`);
  const result = await act(q);
  return Array.isArray(result) ? panel('claude', result) : result;
}

// ---------- the owner's assistant (off unless hands.json asks for it) ------

function chatView(id: string): ChatView | null {
  const meta = registry.get(id);
  if (!meta) return null;
  const elsewhere = held.get(id);
  if (elsewhere) return elsewhere.view as unknown as ChatView;
  // Never loads a chat to answer: one not loaded is doing nothing.
  const session = sessions.get(id);
  return {
    id,
    title: meta.title,
    folder: meta.cwd,
    lastActivityAt: meta.lastActivityAt,
    status: session?.status ?? 'idle',
    busy: session ? session.activity.running || session.activity.agents > 0 : false,
    retryAt: session?.retryAt ?? null,
    waiting: session?.waitingOnOwner ?? [],
  };
}

/** Cards the server itself put in a chat, to put them there again when the chat moves to this process. */
const ownCards = new Map<string, { chatId: string; question: Parameters<HandsHost['ask']>[2]; settle: Parameters<HandsHost['ask']>[3] }>();

const handsHost: HandsHost = {
  chats: () => registry.list().flatMap((meta) => chatView(meta.id) ?? []),
  chat: chatView,
  create(folder, title) {
    const meta = registry.create(folder, title);
    broadcastAll({ kind: 'sessions_changed' });
    return meta.id;
  },
  ask(chatId, requestId, question, settle, raise) {
    ownCards.set(requestId, { chatId, question, settle });
    if (held.has(chatId)) {
      pass(chatId, { op: 'heldAsk', requestId, question, raise });
      return;
    }
    getSession(chatId).askOwner(requestId, [question], (allow, answers) => settle(allow, answers && Object.values(answers)[0]), raise, true);
    if (raise) registry.touch(chatId);
    broadcastAll({ kind: 'sessions_changed' });
  },
  withdraw: (chatId, requestId) => (held.has(chatId) ? pass(chatId, { op: 'permission', requestId, allow: false }) : getSession(chatId).resolvePermission(requestId, false)),
  send(chatId, text) {
    if (held.has(chatId)) return pass(chatId, { op: 'sendMessage', text, clientMessageId: randomUUID() });
    getSession(chatId).sendMessage(text);
    registry.touch(chatId);
  },
  stop: (chatId) => (held.has(chatId) ? pass(chatId, { op: 'interrupt' }) : void getSession(chatId).interrupt()),
  setMode: (chatId, mode) => (held.has(chatId) ? pass(chatId, { op: 'setPermissionMode', mode }) : void getSession(chatId).setPermissionMode(mode)),
  talk(chatId) {
    if (held.has(chatId)) talks.forget(chatId);
    return talks.get(chatId);
  },
  board(chatId) {
    if (held.has(chatId)) boards.forget(chatId);
    return boards.get(chatId);
  },
  isFolder(folder) {
    try {
      return fs.statSync(folder).isDirectory();
    } catch {
      return false;
    }
  },
};

/** Loaded apart, like the board: the chats must not depend on it. */
async function startHands(): Promise<net.Server | null> {
  if (!fs.existsSync(handsConfigPath)) return null;
  const [{ Hands }, { handsConfig, startHandsServer }] = await Promise.all([import('./hands.js'), import('./handsMcp.js')]);
  const config = handsConfig(handsConfigPath, logLine);
  if (!config) return null;
  hands = new Hands(handsJobsPath, handsHost, config.name, logLine);
  hands.restore();
  const open = hands;
  return whenFree(`${config.name}'s way in`, () => startHandsServer(config, open, logLine));
}

// ---------- updating without a restart (see handover.ts) -------------------

/** Set once a newer daemon serves in this one's place: only the chats left here are still its work. */
let holding: Holding | null = null;
/** Set while this daemon can be asked to hand over. */
let handOver: ((client: Client, req: { pid: number; entry: string; version: string | null }) => Promise<unknown>) | null = null;

/** The chats a version before this one is still finishing. */
const held = new HeldChats(
  heldDir,
  {
    push: heldPush,
    state(state) {
      registry.adopt(state.meta as unknown as SessionMeta);
      registry.save();
      broadcastAll({ kind: 'sessions_changed' });
    },
    released(sessionId, meta, engine) {
      registry.adopt(meta as unknown as SessionMeta);
      if (engine === undefined) return void arrive(sessionId, false);
      openHere(sessionId, engine);
      logLine(`session ${sessionId} moved here from the version before this one`);
    },
    lost(state) {
      registry.adopt(state.meta as unknown as SessionMeta);
      const was = state.activity as unknown as ChatActivity;
      void arrive(state.sessionId, was.running || was.agents > 0 || was.background > 0);
    },
    log: logLine,
  },
  isAlive,
);

/** Chats whose engine is being looked for: not to be opened before it is known whether one runs. */
const arriving = new Set<string>();

/** Goes on with an engine left running, or, when that cannot be, ends it and has the turn carried on from what is on disk. */
function takeUp(sessionId: string, engine: EngineRef): void {
  const runs = sessions.get(sessionId)?.engineId;
  if (runs === engine.id) return; // taken up already
  if (runs) return engines?.end(engine.file, engine.id);
  // A turn waiting for its time to be sent again has let go of its engine's.
  const waits = fs.existsSync(pendingTurnPath(sessionId));
  try {
    if (!waits && getSession(sessionId).join(engine)) {
      logLine(`session ${sessionId} goes on with its ${engine.engine} process`);
      return;
    }
  } catch (err) {
    logLine(`session ${sessionId} could not go on with its engine: ${String(err)}`);
  }
  engines?.end(engine.file, engine.id);
  if (!waits) getSession(sessionId).resumeLost();
}

/** A chat whose process went without a word: its engine may still run. */
async function arrive(sessionId: string, working: boolean): Promise<void> {
  arriving.add(sessionId);
  let engine: EngineRef | null = null;
  try {
    for (const k of (await engines?.list()) ?? []) for (const e of k.engines) if (e.session === sessionId) engine = { file: k.file, id: e.id, engine: e.engine, state: e.state };
  } finally {
    arriving.delete(sessionId);
  }
  openHere(sessionId, engine);
  if (!engine && working) getSession(sessionId).resumeLost();
}

/** Engines a daemon left running, by stopping or by crashing. */
async function takeUpAll(): Promise<void> {
  for (const k of (await engines?.list()) ?? []) {
    for (const e of k.engines) {
      if (e.owned || held.has(e.session)) continue;
      if (registry.get(e.session)) takeUp(e.session, { file: k.file, id: e.id, engine: e.engine, state: e.state });
      else engines?.end(k.file, e.id);
    }
  }
  // The machine restarted, or nobody came for an hour: the engines ended with their turns.
  let left: unknown = [];
  try {
    left = JSON.parse(fs.readFileSync(leftPath, 'utf8'));
  } catch {
    return; // none
  }
  fs.rmSync(leftPath, { force: true });
  for (const id of Array.isArray(left) ? left.map(String) : []) {
    if (held.has(id) || !registry.get(id) || sessions.get(id)?.engineId || sessions.get(id)?.retryAt) continue;
    logLine(`session ${id} was left running, and its engine is gone`);
    getSession(id).resumeLost();
  }
}

/** A chat that was held is this process's: its files are read anew, and what waited in it is taken up. */
function openHere(sessionId: string, engine: EngineRef | null = null): void {
  registry.save();
  if (engine) takeUp(sessionId, engine);
  boards.forget(sessionId);
  talks.forget(sessionId);
  if (fs.existsSync(pendingTurnPath(sessionId))) getSession(sessionId).restorePending();
  for (const [requestId, card] of ownCards) if (card.chatId === sessionId) handsHost.ask(sessionId, requestId, card.question, card.settle, false);
  activityChanged(sessionId);
  broadcastAll({ kind: 'sessions_changed' });
}

/** What a held chat sends goes on to whoever follows it here. */
function heldPush(m: Record<string, unknown>): void {
  const sessionId = String(m.sessionId);
  switch (m.kind) {
    case 'event': {
      const event = m.event as PersistedEvent;
      const state = held.get(sessionId);
      if (state) state.info.eventCount = event.seq + 1;
      broadcast(sessionId, { kind: 'event', sessionId, event });
      void push.onEvent(sessionId, registry.get(sessionId)?.title ?? '', event);
      if (event.event.type === 'status') broadcastAll({ kind: 'sessions_changed' });
      hands?.onEvent(sessionId, event);
      return;
    }
    case 'delta':
    case 'thinking_delta':
    case 'agents':
      return broadcast(sessionId, m as unknown as ServerMessage);
    case 'board':
    case 'talk':
      for (const client of clients) if (client.boards.has(sessionId)) client.send(m as unknown as ServerMessage);
      return;
    case 'held_tokens':
      return tokenMeter.record(sessionId, m.usage as Record<string, unknown>, m.messageId as string | undefined);
    case 'held_decision':
      return m.title !== undefined ? decisionAsked(sessionId, String(m.decisionId), String(m.title)) : decisionSettled(sessionId, String(m.decisionId));
    case 'held_settled':
      return ownCards.get(String(m.requestId))?.settle(m.allow === true, m.answer as string | undefined);
    case 'held_mac': {
      const stop = new AbortController();
      heldMacStops.set(String(m.call), stop);
      void macBridge
        .use(sessionId, String(m.tool), m.args as Record<string, unknown>, stop.signal)
        .catch((err: unknown) => ({ text: String(err), isError: true }))
        .then((result) => {
          heldMacStops.delete(String(m.call));
          return held.request(sessionId, { op: 'heldMac', call: m.call, result });
        })
        .catch(() => undefined); // its holder is gone, and the asker with it
      return;
    }
    case 'held_mac_stop':
      return heldMacStops.get(String(m.call))?.abort();
  }
}
const heldMacStops = new Map<string, AbortController>();

/** For a held chat, from this side of the server: nobody waits for the answer. */
function pass(sessionId: string, req: Record<string, unknown>): void {
  void held.request(sessionId, { ...req, sessionId }).catch((err: unknown) => logLine(`${String(req.op)} for ${sessionId}: ${String(err)}`));
}

/** What is about a held chat and still answered here. */
const ANSWERED_HERE = new Set<string>(['uploadChunk', 'workPlaces', 'detach', 'unwatchBoard', 'forkSession']);
/** Choices for every chat: those held elsewhere have to follow them too. */
const FOR_EVERY_CHAT = new Set<string>(['setAccount', 'setGeminiAccount', 'setCodexAccount', 'setAccountReserve', 'setCodexAccountReserve', 'setOptions']);

/** A client's request about a chat an older version holds: asked there, answered as if it were here. */
async function passOn(client: Client, req: Request & { sessionId: string }): Promise<unknown> {
  const { sessionId } = req;
  let result: unknown;
  try {
    result = await held.request(sessionId, { ...req });
  } catch (err) {
    // It moved here in the meantime.
    if (err instanceof Error && err.message === MOVED) return handleRequest(client, req);
    throw err;
  }
  if (req.op === 'deleteSession') {
    held.forget(sessionId);
    return handleRequest(client, req);
  }
  if (!clients.has(client)) return result;
  if (req.op === 'attach') follow(client, sessionId);
  if (req.op === 'watchBoard') client.boards.add(sessionId);
  return result;
}

function follow(client: Client, sessionId: string): void {
  client.attached.add(sessionId);
  let subs = subscribers.get(sessionId);
  if (!subs) subscribers.set(sessionId, (subs = new Set()));
  subs.add(client);
}

const heldState = (sessionId: string): HeldState => ({
  sessionId,
  meta: registry.get(sessionId) as unknown as Record<string, unknown>,
  // How many events there are goes with the events themselves.
  info: { ...sessionInfo(sessionId) } as unknown as Record<string, unknown>,
  activity: activityOf(sessionId) as unknown as Record<string, unknown>,
  view: chatView(sessionId) as unknown as Record<string, unknown>,
});

/** The newer daemon's own requests to the one holding a chat, and those it passes on. */
function handleHeld(m: Record<string, unknown>): unknown {
  if (m.op === 'heldAsk') {
    const requestId = String(m.requestId);
    getSession(String(m.sessionId)).askOwner(
      requestId,
      [m.question as Parameters<DaemonSession['askOwner']>[1][number]],
      (allow, answers) => holding?.push({ kind: 'held_settled', sessionId: m.sessionId, requestId, allow, answer: answers && Object.values(answers)[0] }),
      m.raise === true,
      true,
    );
    return null;
  }
  // Nobody of its own is connected here: what it follows, it follows there.
  return handleRequest({ send: () => undefined, attached: new Set(), boards: new Set() }, m as unknown as Request);
}

function handleRequest(client: Client, req: Request): unknown | Promise<unknown> {
  if ('sessionId' in req && held.has(req.sessionId)) {
    if (!ANSWERED_HERE.has(req.op)) return passOn(client, req as Request & { sessionId: string });
    if (req.op === 'forkSession') boards.forget(req.sessionId);
  }
  if (FOR_EVERY_CHAT.has(req.op)) held.tell({ ...req });
  if ((req.op as string) === 'handover') {
    if (!client.local || !handOver) throw new Error('This server cannot hand over now');
    const next = req as unknown as { pid: number; entry: string; version: string | null };
    const ours = process.env.CLAUDE_PERSIST_VERSION ?? null;
    if (!makesWay(ours, next.version)) throw new Error(`version ${ours} is serving, and ${next.version} is not newer`);
    return handOver(client, next);
  }
  switch (req.op) {
    case 'hello':
      return {
        protocolVersion: PROTOCOL_VERSION,
        pid: process.pid,
        // Told to us by the extension that spawned us; absent in a dev checkout.
        version: process.env.CLAUDE_PERSIST_VERSION ?? null,
        // process.argv[1] is the daemon entry the extension spawned us with.
        // The client checks it still exists: an upgrade that doesn't change
        // the protocol keeps this daemon alive on purpose, but VS Code has by
        // then deleted the versioned extension directory this file — and the
        // bundled SDK, and its native `claude` binary — was loaded from.
        entry: process.argv[1] ?? '',
        ...(handOver ? { handover: HANDOVER } : {}),
      } satisfies HelloResult;
    case 'listSessions':
      return inOneLook(() => registry.list().map((meta) => sessionInfo(meta.id)));
    case 'createSession': {
      const meta = registry.create(req.cwd, req.title);
      if (req.engine === 'codex') startCodexInstall();
      // codex-core: a chat may start on Codex.
      if (req.engine === 'gemini' || req.engine === 'codex') {
        meta.engine = req.engine;
        registry.save();
      }
      broadcastAll({ kind: 'sessions_changed' });
      return sessionInfo(meta.id);
    }
    case 'setSessionEngine': {
      if (req.engine === 'codex') startCodexInstall();
      // codex-core: a chat may move to Codex.
      if (req.engine !== 'claude' && req.engine !== 'gemini' && req.engine !== 'codex') throw new Error(`Unknown engine: ${String(req.engine)}`);
      getSession(req.sessionId).setEngine(req.engine);
      broadcastAll({ kind: 'sessions_changed' });
      return sessionInfo(req.sessionId);
    }
    case 'listGeminiModels':
      return gemini.listModels(activeGeminiStatusAccount());
    case 'geminiStatus':
      return readGeminiAccountUsage(activeGeminiStatusAccount());
    case 'listGeminiAccounts':
      return geminiAccountsWithUsage();
    case 'setGeminiAccount': {
      if (!geminiAccountsStore.list().some((a) => accountKey(a.configDir) === accountKey(req.configDir))) {
        throw new Error('No such Gemini account');
      }
      return activateGeminiAccount(req.configDir, 'chosen');
    }
    case 'setSessionGeminiAccount': {
      if (!registry.get(req.sessionId)) throw new Error(`Unknown session: ${req.sessionId}`);
      if (!geminiAccountsStore.list().some((a) => accountKey(a.configDir) === accountKey(req.configDir))) {
        throw new Error('No such Gemini account');
      }
      geminiRotation.move(req.sessionId, req.configDir, 'chosen');
      return sessionInfo(req.sessionId);
    }
    case 'startGeminiLogin':
      return geminiLogins.start(req.name);
    case 'finishGeminiLogin':
      return geminiLogins.finish(req.loginId, req.code).then(async (result) => {
        pollGeminiAccounts();
        const signedIn = result.configDir;
        const repaired = geminiAccountsStore.list().find((a) => accountKey(a.configDir) === accountKey(signedIn));
        geminiRotation.clearAccountFailure(repaired ? geminiIdentityOf(repaired) : accountKey(signedIn));
        const status = await readGeminiAccountUsage(signedIn, true);
        if (shouldActivateAfterSignIn(geminiAccountsWithUsage(), signedIn)) {
          activateGeminiAccount(signedIn, 'signed in');
        } else {
          broadcastGeminiAccounts();
        }
        if (!gemini.cachedModels.length && status.signedIn) {
          void gemini.listModels(signedIn).catch(() => undefined);
        }
        return status;
      });
    case 'cancelGeminiLogin':
      geminiLogins.cancel(req.loginId);
      return null;
    case 'listCodexModels':
      return ensureCodexInstalled().then(() => codex.listModels(activeCodexStatusAccount()));
    case 'codexStatus':
      return readCodexAccountUsage(activeCodexStatusAccount());
    case 'installCodex':
      return ensureCodexInstalled().then(() => readCodexAccountUsage(activeCodexStatusAccount()));
    case 'startCodexLogin':
      return ensureCodexInstalled().then(() => codexLogins.start(req.name));
    case 'cancelCodexLogin':
      codexLogins.cancel(req.loginId);
      return null;
    case 'listCodexAccounts':
      return codexAccountsWithUsage();
    case 'setCodexAccount':
      requireCodexAccount(req.configDir);
      return activateCodexAccount(req.configDir, 'chosen');
    case 'setSessionCodexAccount':
      if (!registry.get(req.sessionId)) throw new Error(`Unknown session: ${req.sessionId}`);
      requireCodexAccount(req.configDir);
      codexRotation.move(req.sessionId, req.configDir, 'chosen');
      return sessionInfo(req.sessionId);
    case 'setCodexAccountReserve': {
      requireCodexAccount(req.configDir);
      codexReserves.set(accountKey(req.configDir), req.percent);
      codexRotation.keepReserve(req.configDir);
      return broadcastCodexAccounts();
    }
    case 'forkSession': {
      const meta = registry.fork(req.sessionId, (from, to) => {
        try {
          fs.copyFileSync(sessionLogPath(from), sessionLogPath(to));
        } catch {
          // No history on disk yet: the fork opens empty but still carries on the conversation.
        }
        try {
          boards.copy(from, to);
        } catch (err) {
          logLine(`could not copy the task board of ${from}: ${String(err)}`);
        }
      });
      broadcastAll({ kind: 'sessions_changed' });
      return sessionInfo(meta.id);
    }
    case 'attach': {
      const session = getSession(req.sessionId);
      follow(client, req.sessionId);
      const limit = req.limit && req.limit > 0 ? req.limit : DEFAULT_REPLAY_LIMIT;
      // eventsSince keeps the newest `limit` itself, so a huge transcript is
      // never materialized just to throw most of it away.
      const { events, hasEarlier } = session.eventsSince(req.sinceSeq, limit);
      session.sayAgents();
      return {
        info: sessionInfo(req.sessionId),
        events,
        hasEarlier,
      };
    }
    case 'setSessionCwd': {
      if (!path.isAbsolute(req.cwd)) throw new Error('The folder must be an absolute path');
      let isDir = false;
      try {
        isDir = fs.statSync(req.cwd).isDirectory();
      } catch {
        // missing
      }
      if (!isDir) throw new Error(`${req.cwd} is not a folder on this machine`);
      getSession(req.sessionId).moveTo(path.resolve(req.cwd));
      broadcastAll({ kind: 'sessions_changed' });
      return sessionInfo(req.sessionId);
    }
    case 'workPlaces': {
      const meta = registry.get(req.sessionId);
      if (!meta) throw new Error(`unknown session ${req.sessionId}`);
      const info = findGitDir(meta.cwd);
      if (!info) return { places: [] };
      const registered = registeredWorktrees(info);
      const owners = dirsInUseBySession(registered.map((w) => w.path));
      const active = [...owners].filter(([, ids]) => ids.has(req.sessionId)).map(([dir]) => dir);
      return { places: workPlaces(info, meta.cwd, active) };
    }
    case 'registerPush':
      return push.register(req.token, req.kinds);
    case 'unregisterPush':
      push.unregister(req.token);
      return null;
    case 'macHello':
      return macBridge.hello(client, { run: req.run, name: req.name, os: req.os, version: req.version });
    case 'macBye':
      macBridge.bye(client);
      return null;
    case 'macProgress':
      macBridge.progress(client, req.callId, req.state, req.output);
      return null;
    case 'macResult':
      macBridge.result(client, req.callId, { text: String(req.text ?? ''), isError: req.isError === true, ...(req.image ? { image: req.image } : {}) });
      return null;
    case 'appRelease':
      return appRelease({ download: req.download === true });
    case 'uploadChunk': {
      if (!registry.get(req.sessionId)) throw new Error(`unknown session ${req.sessionId}`);
      return uploadChunk(req);
    }
    case 'history': {
      const limit = req.limit && req.limit > 0 ? Math.min(req.limit, 1000) : DEFAULT_REPLAY_LIMIT;
      return getSession(req.sessionId).eventsBefore(req.beforeSeq, limit);
    }
    case 'detach': {
      client.attached.delete(req.sessionId);
      subscribers.get(req.sessionId)?.delete(client);
      return null;
    }
    case 'sendMessage': {
      const session = getSession(req.sessionId);
      // A retry of a message already here writes no second copy of its images.
      const duplicate = req.clientMessageId !== undefined && session.hasClientMessage(req.clientMessageId);
      const attachments = duplicate
        ? (req.attachments ?? [])
        : keepImageCopies(req.sessionId, loadImageData(req.attachments ?? []));
      const accepted = session.sendMessage(req.text, attachments, req.clientMessageId);
      if (accepted) registry.touch(req.sessionId);
      // With the message, so an answer is marked exactly when the chat has it.
      if (req.boardAnswer) {
        try {
          boards.answer(req.sessionId, req.boardAnswer.decisionId, req.boardAnswer.option);
        } catch (err) {
          // The chat has the answer; failing now would make the phone send it for ever.
          logLine(`could not mark a decision answered: ${String(err)}`);
        }
      }
      return { duplicate: !accepted };
    }
    case 'serverStats':
      return { ...statsSampler.sample(), tokens: tokenMeter.snapshot() };
    case 'fsHighlight':
      // Loaded on first use: Shiki is large, and most daemons never colour a file.
      return import('./highlight.js').then(({ highlightFile }) => highlightFile(req.path, req.theme));
    case 'fsMkdir':
      return makeDirectory(req.path);
    case 'fsList':
      return listDirectory(req.path);
    case 'fsRead':
      return readFileSlice(req.path, req.offset, req.length);
    case 'feed': {
      feedSubscribers.add(client);
      return recentFeed(req.limit);
    }
    case 'unfeed':
      feedSubscribers.delete(client);
      return null;
    case 'processes':
      return processSampler.sample(req.limit ?? 40);
    case 'killProcess': {
      // Judged against a fresh look, not the phone's possibly stale one.
      const snapshot = processSampler.sample(100_000).processes;
      const result = killProcess(req.pid, req.signal ?? 'SIGTERM', req.tree ?? false, snapshot, childrenFrom(realProcSource));
      logLine(`killProcess ${req.pid} ${req.signal ?? 'SIGTERM'}${req.tree ? ' (tree)' : ''}: ${JSON.stringify(result)}`);
      return result;
    }
    case 'reapOrphans': {
      const orphans = processSampler.orphans();
      const snapshot = processSampler.sample(100_000).processes;
      const signal = req.signal ?? 'SIGTERM';
      const results = orphans.map((o) => ({
        pid: o.pid,
        command: o.command,
        ...killProcess(o.pid, signal, false, snapshot, childrenFrom(realProcSource)),
      }));
      logLine(`reapOrphans ${signal}: ${orphans.length} processes`);
      return { reaped: results, freedBytes: orphans.reduce((n, o) => n + o.rssBytes, 0) };
    }
    case 'interrupt': {
      void getSession(req.sessionId).interrupt();
      return null;
    }
    case 'permission': {
      getSession(req.sessionId).resolvePermission(req.requestId, req.allow, req.message, req.answers);
      return null;
    }
    case 'setPermissionMode': {
      void getSession(req.sessionId).setPermissionMode(req.mode);
      return null;
    }
    case 'setAutoApprove': {
      return getSession(req.sessionId)
        .setAutoApprove(req.on)
        .then(() => {
          broadcastAll({ kind: 'sessions_changed' });
          return null;
        });
    }
    case 'setSessionOptions': {
      void getSession(req.sessionId).setOptions({ model: req.model, effort: req.effort });
      broadcastAll({ kind: 'sessions_changed' });
      return null;
    }
    case 'renameSession': {
      const title = req.title.trim();
      if (!title) throw new Error('Title cannot be empty');
      // Marked as yours, so nothing generated overwrites it later.
      registry.rename(req.sessionId, title, { byUser: true });
      broadcastAll({ kind: 'sessions_changed' });
      return sessionInfo(req.sessionId);
    }
    case 'listModels':
      return modelCache ?? probeModels();
    case 'listRateLimits':
      return usage;
    case 'listClaudeSessions':
      return listClaudeSessions();
    case 'importClaudeSession': {
      const meta = importClaudeSession(registry, req.file);
      broadcastAll({ kind: 'sessions_changed' });
      return sessionInfo(meta.id);
    }
    case 'deleteSession': {
      void sessions.get(req.sessionId)?.dispose(); // never rejects; nothing to await on
      sessions.delete(req.sessionId);
      subscribers.delete(req.sessionId);
      registry.delete(req.sessionId);
      try {
        fs.unlinkSync(sessionLogPath(req.sessionId));
      } catch {
        // already gone
      }
      boards.remove(req.sessionId);
      talks.remove(req.sessionId);
      hands?.onDeleted(req.sessionId);
      broadcastAll({ kind: 'sessions_changed' });
      return null;
    }
    case 'watchBoard': {
      if (!registry.get(req.sessionId)) throw new Error(`unknown session ${req.sessionId}`);
      client.boards.add(req.sessionId);
      return boards.get(req.sessionId);
    }
    case 'chatHeads':
      return inOneLook(() => registry.list().flatMap(({ id }) => {
        // Its holder writes the board of a chat held elsewhere.
        if (held.has(id)) boards.forget(id);
        const { status, busy } = sessionInfo(id);
        return chatHead(id, boards.get(id), status === 'running' || busy === true) ?? [];
      }));
    case 'unwatchBoard':
      client.boards.delete(req.sessionId);
      return null;
    case 'talk': {
      if (!registry.get(req.sessionId)) throw new Error(`unknown session ${req.sessionId}`);
      const { replies, asked } = talks.get(req.sessionId);
      const state: TalkState = { replies: replies.filter((r) => r.seq > req.sinceSeq), asked, activity: activityOf(req.sessionId) };
      return state;
    }
    case 'agentLog':
      return sessions.get(req.sessionId)?.agentLog(req.agentId, req.sinceSeq) ?? { events: [], done: true, hasEarlier: false };
    case 'boardAgents':
      // Never loads a chat to answer: one not loaded has no agents.
      return workIn(req.sessionId);
    case 'setOptions': {
      if (typeof req.switchAccountOnLimit === 'boolean') {
        options.switchAccountOnLimit = req.switchAccountOnLimit;
      }
      return options;
    }
    case 'startLogin':
      return logins.start(req.name, req.purpose === 'token' ? 'token' : 'login');
    case 'submitLoginCode':
      return logins.submitCode(req.loginId, req.code).then((result) => {
        // A setup-token: handed back as is; no account is signed in or switched.
        if (result.token !== undefined) return result;
        if (!result.ok || !result.configDir) return result;
        // Make the account we just signed into the one in use. Without this the
        // panel reported success and every message went on failing against the
        // unauthenticated default — the single worst first-run experience here.
        pollAccounts();
        // The default account is `null` in the account list, not its path, so a
        // sign-in to ~/.claude has to be translated back or it would activate
        // an "account" nothing in the list matches.
        const signedIn =
          result.configDir === accountsStore.dirs.claudeDir ? null : result.configDir;
        // A fresh token is exactly what "unusable" was waiting for.
        const repaired = accountsStore.list().find((a) => accountKey(a.configDir) === accountKey(signedIn));
        rotation.unusable.delete(repaired ? identityOf(repaired) : accountKey(signedIn));
        // Only when the account in use cannot work: switching restarts every
        // chat, and re-signing in a spare account must not interrupt them.
        if (shouldActivateAfterSignIn(accountsWithUsage(), signedIn)) activateAccount(signedIn, 'signed in');
        else broadcastAccounts(accountsStore.list());
        return result;
      });
    case 'cancelLogin': {
      logins.cancel(req.loginId);
      return null;
    }
    case 'mcpServers':
      return getSession(req.sessionId).mcpPanel();
    case 'mcpReconnect':
      return mcpAction(req.sessionId, `reconnect ${req.server}`, async (q) => {
        const { rows, error } = await mcpReconnect(q, req.server);
        return panel('claude', rows, undefined, error);
      });
    case 'mcpSetEnabled':
      return mcpAction(req.sessionId, `${req.enabled ? 'enable' : 'disable'} ${req.server}`, async (q) => {
        const { rows, error } = await mcpSetEnabled(q, req.server, req.enabled);
        return panel('claude', rows, undefined, error);
      });
    case 'mcpSignIn':
      return mcpAction(req.sessionId, `sign in to ${req.server}`, (q) => mcpSignIn(q, req.server));
    case 'mcpSignInCallback':
      return mcpAction(req.sessionId, `finish sign-in to ${req.server}`, async (q) => {
        const { rows, error } = await mcpSubmitCallback(q, req.server, req.callbackUrl);
        return panel('claude', rows, undefined, error);
      });
    case 'mcpSignOut':
      return mcpAction(req.sessionId, `sign out of ${req.server}`, (q) => mcpSignOut(q, req.server));
    case 'stopAgent':
      return getSession(req.sessionId).stopAgent(req.taskId);
    case 'listAccounts':
      return accountsWithUsage();
    case 'setSessionAccount': {
      if (!registry.get(req.sessionId)) throw new Error(`Unknown session: ${req.sessionId}`);
      if (!accountsStore.list().some((a) => accountKey(a.configDir) === accountKey(req.configDir))) throw new Error('No such account');
      chatAccounts.move(req.sessionId, req.configDir, 'chosen');
      return sessionInfo(req.sessionId);
    }
    case 'setAccountReserve': {
      if (!accountsStore.list().some((a) => accountKey(a.configDir) === accountKey(req.configDir))) throw new Error('No such account');
      reserves.set(accountKey(req.configDir), req.percent);
      keepReserve(req.configDir);
      const accounts = accountsWithUsage();
      broadcastAccounts(accountsStore.list());
      return accounts;
    }
    case 'setAccount': {
      const accounts = accountsWithUsage(accountsStore.setActive(req.configDir));
      // The default for every chat: none keeps an account of its own.
      for (const meta of registry.list()) delete meta.account;
      registry.save();
      // Live queries were launched with the previous account's env (or none);
      // tear them down so the next message spawns fresh under the new one.
      // Sessions and transcripts are untouched — only the in-flight SDK query.
      for (const session of sessions.values()) session.disposeActiveQuery();
      broadcastAccounts(accounts);
      broadcastAll({ kind: 'sessions_changed' });
      return accounts;
    }
    default:
      throw new Error(`Unknown op: ${(req as { op: string }).op}`);
  }
}

const clients = new Set<Client>();

/** A new connection, however it arrived. */
function openClient(send: (message: ServerMessage) => void): Client {
  const client: Client = { attached: new Set(), boards: new Set(), send };
  clients.add(client);
  return client;
}

/** Forget a connection and everything it was subscribed to. */
function closeClient(client: Client): void {
  clients.delete(client);
  sockets.delete(client);
  feedSubscribers.delete(client);
  macBridge.leave(client);
  for (const sessionId of client.attached) subscribers.get(sessionId)?.delete(client);
}

/** The editors' connections, to end them when a newer daemon takes over. */
const sockets = new Map<Client, net.Socket>();

function onConnection(socket: net.Socket): void {
  const client = openClient((message) => {
    if (!socket.destroyed) socket.write(`${JSON.stringify(message)}\n`);
  });
  client.local = true;
  sockets.set(client, socket);

  let buffer = '';
  socket.on('data', (chunk) => {
    buffer += chunk.toString('utf8');
    let newline;
    while ((newline = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      if (!line.trim()) continue;
      let req: Request;
      try {
        req = JSON.parse(line) as Request;
      } catch {
        continue;
      }
      try {
        Promise.resolve(handleRequest(client, req)).then(
          (result) => client.send({ kind: 'response', id: req.id, ok: true, result }),
          (err) =>
            client.send({
              kind: 'response',
              id: req.id,
              ok: false,
              error: err instanceof Error ? err.message : String(err),
            }),
        );
      } catch (err) {
        client.send({
          kind: 'response',
          id: req.id,
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  });

  const cleanup = (): void => closeClient(client);
  socket.on('close', cleanup);
  socket.on('error', cleanup);
}

/** How long SDK query teardown gets before we exit anyway. */
const SHUTDOWN_GRACE_MS = 2000;
/** How often to confirm the socket we bound is still the one at socketPath. */
const SOCKET_WATCH_MS = 5000;

/** Set once teardown begins, so the socket watcher stops second-guessing it. */
let shuttingDown = false;

const holderFiles = (): string[] => {
  try {
    return fs.readdirSync(heldDir).filter((f) => f.endsWith('.sock') && !f.endsWith('.http.sock'));
  } catch {
    return [];
  }
};

/** How long the rest of the start waits for a port. */
const PORT_WAIT_MS = 5000;

/**
 * Listens as soon as the port is free. The daemon before this one lets go of it
 * a moment after its lock, and whoever else has it may leave later, so this
 * never gives up.
 */
async function whenFree<T>(what: string, listen: () => Promise<T>): Promise<T> {
  const since = Date.now();
  for (let told = false; ; ) {
    try {
      return await listen();
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw err;
      const long = Date.now() - since >= PORT_WAIT_MS;
      if (long && !told) logLine(`${what}: its port is in use; trying until it is free`);
      told ||= long;
      await new Promise((r) => setTimeout(r, long ? 1000 : 100));
    }
  }
}

/** Waits for `ready`, but no longer than a port is worth: the chats must not wait for it. */
const soon = (ready: Promise<unknown> | null): Promise<unknown> => Promise.race([ready, new Promise((r) => setTimeout(r, PORT_WAIT_MS + 500).unref())]);

/**
 * Tool calls of an engine that started under an older version: it still knows
 * them by the gateway's address, and only its own daemon can answer.
 */
function toHolder(req: http.IncomingMessage, res: http.ServerResponse, url: string): boolean {
  const id = /^\/mcp\/(?:taskboard|mac)\/([^/]+)$/.exec(url)?.[1];
  const target = id && held.httpSocket(decodeURIComponent(id));
  if (!target || !isLoopbackRequest(req)) return false;
  const onward = http.request({ socketPath: target, path: req.url, method: req.method, headers: req.headers }, (answer) => {
    res.writeHead(answer.statusCode ?? 502, answer.headers);
    answer.pipe(res);
  });
  onward.on('error', () => {
    if (!res.headersSent) res.writeHead(502);
    res.end();
  });
  res.on('close', () => onward.destroy());
  req.pipe(onward);
  return true;
}

async function start(): Promise<void> {
  if (!(await claimOwnership({ lockFile: lockPath, socketPath, log: logLine }))) {
    process.exit(0);
  }
  // The lock is ours, so any socket file still sitting here is stale by
  // definition — no live daemon could have been holding it. A Windows named
  // pipe has no file to remove: it disappears with the process that owned it.
  if (socketIsFile) {
    try {
      fs.unlinkSync(socketPath);
    } catch {
      // wasn't there
    }
  }

  /** Every server we've bound; kept so shutdown closes them all. */
  const servers: net.Server[] = [];
  /** Identifies the socket file we bound, so shutdown doesn't delete someone else's. */
  let boundIno: number | null = null;

  let gateway: { close(): Promise<void> } | null = null;

  const onServerError = (err: Error): void => {
    // Previously unhandled: EADDRINUSE was swallowed by the uncaughtException
    // logger and left this process alive with no listener at all — a zombie
    // that the next client's probe would connect to and then hang against,
    // forever, because requests had no timeout either.
    logLine(`server error, exiting: ${String(err)}`);
    releaseLock();
    process.exit(1);
  };

  const bind = (): void => {
    const server = net.createServer(onConnection);
    servers.push(server);
    server.on('error', onServerError);
    server.listen(socketPath, () => {
      // A named pipe is neither chmod-able nor stat-able. Its access is already
      // limited to this session, and with no inode there is nothing for the
      // self-heal watch below to compare — it stands down via boundIno === null.
      if (socketIsFile) {
        fs.chmodSync(socketPath, 0o600);
        try {
          boundIno = fs.statSync(socketPath).ino;
        } catch {
          boundIno = null;
        }
      }
      logLine(`daemon listening on ${socketPath} (pid ${process.pid})`);
    });
  };
  if (takenOver?.mac) macBridge.takeOver(takenOver.mac);
  // Before anyone is served: a chat held elsewhere must not be opened here.
  await held.find();
  await takeUpAll();
  const renewing = setInterval(() => {
    for (const s of sessions.values()) s.renew();
  }, 15_000);
  renewing.unref();
  bind();

  let guard: { stop(): void } | null = null;
  // The phone's way in. See gateway.ts; off unless gateway.json asks for it.
  const mobilePort = gatewayPort();
  if (mobilePort !== null && gatewayProtect()) {
    if (process.platform === 'linux') {
      void import('./memoryGuard.js').then(({ guardMemory }) => {
        guard = guardMemory(logLine);
      });
    }
    void import('./rescue.js').then(({ protectRescuePath, rescueTargets, sweepInherited, SWEEP_MS }) => {
      const targets = rescueTargets(realProcSource);
      protectRescuePath(targets, logLine, undefined, () => {
        // Children inherit the protection; take it back from all but the targets.
        const keep = new Set(targets);
        const sweep = (): void => {
          const reset = sweepInherited(realProcSource.pids(), keep);
          if (reset.length) logLine(`rescue: took inherited protection back from ${reset.length} process(es)`);
        };
        sweep();
        setInterval(sweep, SWEEP_MS).unref();
      });
    });
  }
  const gatewayReady =
    mobilePort !== null
      ? // Loaded only when switched on: the gateway pulls in `ws`, and a daemon
        // that most people run without it must never fail to start over it.
        import('./gateway.js')
          .then(({ startGateway }) =>
            whenFree('gateway', () => startGateway<Client>({
              port: mobilePort,
              handlers: {
                // Streamed text gathered a few times a second: on a phone each frame is
                // radio time and a redraw (see coalesce.ts).
                open: (send) => {
                  const sender = coalescingSender(send as (message: ServerMessage) => void);
                  const client = openClient((m) => sender.send(m));
                  client.dispose = sender.close;
                  return client;
                },
                // The phone's requests leave a trace: every refusal with its reason, and
                // each message and finished upload, so a queue stuck on a phone can be
                // read from here instead of guessed at.
                request: async (client, req) => {
                  const r = req as unknown as Request;
                  try {
                    const opStarted = Date.now();
                    const result = await handleRequest(client, r);
                    if (r.op === 'uploadChunk') logLine(uploadTiming('socket', r.uploadId, Buffer.byteLength(r.data ?? '', 'base64'), r.offset, opStarted, opStarted, Date.now()));
                    if (r.op === 'sendMessage') logLine(`gateway sendMessage ${r.clientMessageId ?? '-'} to ${r.sessionId}: ${(result as { duplicate?: boolean })?.duplicate ? 'duplicate' : 'accepted'}`);
                    if (r.op === 'uploadChunk' && (result as { path?: string })?.path) logLine(`gateway upload ${r.uploadId} done: ${(result as { path: string }).path}`);
                    return result;
                  } catch (err) {
                    logLine(`gateway ${r.op} failed: ${err instanceof Error ? err.message : String(err)}`);
                    throw err;
                  }
                },
                close: (client) => {
                  client.dispose?.();
                  closeClient(client);
                },
              },
              log: logLine,
              http: (req, res, url) => {
                if (toHolder(req, res, url)) return true;
                if (req.method !== 'PUT' || !url.endsWith('/upload')) return false;
                handleHttpUpload(req, res, (id) => registry.get(id) !== undefined, logLine);
                return true;
              },
              boardMcp: (id) => (registry.get(id) ? boardAccess(id) : null),
              macMcp: (id) => (registry.get(id) ? macUse(id) : null),
            })),
          )
          .then((gw) => {
            boardMcpPort = gw.port;
            gateway = gw;
          })
          .catch((err: unknown) => {
            // A taken port must not take the daemon with it: the editor does not
            // need the gateway, and losing every chat to a port clash would be absurd.
            logLine(`gateway did not start on port ${mobilePort}: ${String(err)}`);
          })
      : null;

  /**
   * Self-heal: notice when our socket file stops being ours.
   *
   * Builds up to 0.7.32 unlink socketPath unconditionally on shutdown, so an
   * older daemon exiting during an upgrade silently deletes the socket a newer
   * one is serving on. The newer daemon stayed alive and healthy while being
   * completely unreachable — clients got ENOENT, and because it still held the
   * lock, every replacement they spawned exited as "already running".
   *
   * Rebinding costs one stat every few seconds and turns that permanent wedge
   * into a few seconds of downtime. A fresh server is bound rather than reusing
   * the old one, because close() only completes once existing connections end,
   * and those connections are still perfectly good.
   */
  const socketWatch = setInterval(() => {
    if (shuttingDown || boundIno === null) return;
    let ino: number | null = null;
    try {
      ino = fs.statSync(socketPath).ino;
    } catch {
      ino = null;
    }
    if (ino === boundIno) return;
    if (ino === null) {
      logLine('socket file vanished (an older daemon unlinked it) — rebinding');
      boundIno = null;
      bind();
      return;
    }
    // Someone else bound a new socket at our path. Two servers answering as
    // "the daemon" is worse than none: they would both append to the same
    // session logs and race registry writes. Newest wins; stand down.
    logLine(`socket at ${socketPath} is now owned by another daemon — exiting`);
    releaseLock();
    process.exit(0);
  }, SOCKET_WATCH_MS);
  socketWatch.unref();

  await soon(gatewayReady);
  await soon(
    startHands().then(
      (server) => server && servers.push(server),
      (err: unknown) => logLine(`the assistant's way in did not start: ${String(err)}`),
    ),
  );

  // Re-arm any turn parked by a rate limit before this daemon restarted. These
  // sessions are constructed eagerly (normally they load lazily on attach),
  // because nothing would otherwise touch them until the user came back — which
  // is precisely the waiting-around this feature exists to remove.
  for (const sessionId of pendingTurnSessionIds()) {
    if (held.has(sessionId) || sessions.get(sessionId)?.retryAt) continue; // finished elsewhere, or taken up when it moved here
    if (!registry.get(sessionId)) {
      try {
        fs.unlinkSync(pendingTurnPath(sessionId));
      } catch {
        // session was deleted; drop its orphaned parked turn
      }
      continue;
    }
    try {
      getSession(sessionId).restorePending();
    } catch (err) {
      logLine(`could not restore queued turn for ${sessionId}: ${String(err)}`);
    }
  }

  // Rules, skills, and MCP servers stay synced across Claude accounts and Gemini.
  syncSharedSetup(accountsStore.dirs);

  // Seed the cache, then keep watching for logins.
  lastAccountsJson = JSON.stringify(accountsStore.list());
  const accountsTimer = setInterval(pollAccounts, ACCOUNTS_POLL_MS);
  accountsTimer.unref();
  void readAllLimits();
  const limitsTimer = setInterval(() => void readAllLimits(), LIMITS_POLL_MS);
  limitsTimer.unref();
  // Whether Gemini can be offered when Claude runs out has to be known then,
  // not asked for: read every signed-in Google account now and keep them fresh.
  const geminiDirs = geminiAccountsStore.dirs;
  shareGeminiConfig(geminiDirs.geminiDir, geminiDirs.accountsDir, logLine);
  lastGeminiAccountsJson = JSON.stringify(geminiAccountsWithUsage());
  const geminiAccountsTimer = setInterval(pollGeminiAccounts, ACCOUNTS_POLL_MS);
  geminiAccountsTimer.unref();
  void readAllGeminiUsage();
  const geminiTimer = setInterval(() => void readAllGeminiUsage(true), GEMINI_STATUS_TTL_MS);
  geminiTimer.unref();
  // Codex the same way: every CODEX_HOME read now (a login made with `codex
  // login` is found by asking), then kept fresh.
  lastCodexAccountsJson = JSON.stringify(codexAccountsWithUsage());
  const codexAccountsTimer = setInterval(pollCodexAccounts, ACCOUNTS_POLL_MS);
  codexAccountsTimer.unref();
  void readAllCodexUsage();
  const codexTimer = setInterval(() => void readAllCodexUsage(true), CODEX_STATUS_TTL_MS);
  codexTimer.unref();

  // Copies of versions nothing runs from any more. Not when some older one could not be reached.
  if (fs.existsSync(versionsDir) && held.dirs.length === holderFiles().length) {
    const kept = ((await engines?.list()) ?? []).flatMap((k) => [k.dir, ...k.engines.map((e) => e.command)]);
    const gone = cleanVersions(versionsDir, [process.argv[1] ?? '', ...held.dirs, ...kept]);
    if (gone.length) logLine(`removed old versions: ${gone.join(', ')}`);
  }

  handOver = async function giveWay(asker, next) {
    handOver = null; // once
    const file = path.join(heldDir, `${process.pid}.sock`);
    const respawnFrom = [next.entry, process.argv[1] ?? ''];
    const hold = new Holding({
      ids: () => [...sessions.keys()],
      state: heldState,
      movable: (id) => sessions.get(id)?.movable ?? true,
      portable: (id) => sessions.get(id)?.portable ?? false,
      async close(id, leave) {
        const session = sessions.get(id);
        const engine = leave ? await session?.leave() : await Promise.race([session?.dispose(), new Promise<void>((r) => setTimeout(r, 10_000))]);
        sessions.delete(id);
        return engine ?? null;
      },
      handle: handleHeld,
      empty() {
        logLine('every chat has moved to the new version; leaving');
        finishHolding();
      },
      respawn(attempt) {
        // The new one, then this one: chats must have a server, whichever it is.
        const entry = respawnFrom[attempt % 2];
        if (!entry || !fs.existsSync(entry)) return;
        const version = attempt % 2 ? process.env.CLAUDE_PERSIST_VERSION : next.version;
        logLine(`nobody is serving; starting ${entry}`);
        spawn(process.execPath, [entry], { detached: true, stdio: 'ignore', env: { ...process.env, ...(version ? { CLAUDE_PERSIST_VERSION: version } : {}) } }).on('error', (err) => logLine(String(err))).unref();
      },
      log: logLine,
    });
    let heldServer: net.Server;
    let heldHttp: http.Server;
    const finishHolding = (): void => {
      heldServer.close();
      heldHttp.close();
      for (const f of [file, httpSocketOf(file)]) fs.rmSync(f, { force: true });
      setTimeout(() => process.exit(0), 200);
    };
    try {
      heldServer = await serveWire(file, (socket) => hold.accept(socket));
      heldHttp = http.createServer((req, res) => {
        const url = (req.url ?? '/').split('?')[0];
        const max = 1024 * 1024 * 32;
        const here = (id: string): boolean => sessions.has(id);
        if (handleMacMcpRequest(req, res, url, (id) => (here(id) ? macUse(id) : null), max)) return;
        if (handleBoardMcpRequest(req, res, url, (id) => (here(id) ? boardAccess(id) : null), max)) return;
        res.writeHead(404).end();
      });
      await new Promise<void>((resolve, reject) => {
        fs.rmSync(httpSocketOf(file), { force: true });
        heldHttp.once('error', reject);
        heldHttp.listen(httpSocketOf(file), resolve);
      });
      fs.chmodSync(httpSocketOf(file), 0o600);
    } catch (err) {
      hold.stop();
      handOver = giveWay; // still the one serving
      throw err;
    }

    // From here on in one go: nothing may come between this daemon and the next.
    clearInterval(socketWatch);
    boundIno = null;
    registry.save();
    registry.handedOver = () => hold.changed();
    for (const store of [accountUsage, geminiUsage, codexUsage]) store.handedOver = true;
    hands = null;
    codexLogins.cancelAll();
    const mac = macBridge.handOver((sessionId, tool, args, signal) => hold.mac(sessionId, tool, args, signal));
    held.close();
    for (const [id, session] of [...sessions]) {
      if (session.open) continue;
      sessions.delete(id);
      void session.dispose();
    }
    holding = hold;
    guard?.stop(); // the newer one's from now on
    // Whoever looks for a daemon now finds it starting, not missing.
    fs.writeFileSync(`${lockPath}.next`, lockText(next.pid));
    fs.renameSync(`${lockPath}.next`, lockPath);
    for (const server of servers) server.close();
    if (socketIsFile) fs.rmSync(socketPath, { force: true });
    void gateway?.close();
    for (const [client, socket] of [...sockets]) if (client !== asker) socket.destroy();
    logLine(`handing over to version ${next.version ?? 'unknown'} (pid ${next.pid}); ${sessions.size} chat(s) stay here until they are done`);
    return { mac };
  };

  let finished = false;
  const finish = (): void => {
    if (finished) return;
    finished = true;
    process.exit(0);
  };

  const shutdown = (signal: string): void => {
    if (shuttingDown) return; // a second SIGTERM must not re-enter teardown
    shuttingDown = true;
    clearInterval(socketWatch);
    clearInterval(accountsTimer);
    clearInterval(limitsTimer);
    clearInterval(geminiAccountsTimer);
    clearInterval(geminiTimer);
    clearInterval(codexAccountsTimer);
    clearInterval(codexTimer);
    codexLogins.cancelAll();
    logLine(`daemon shutting down (${signal})`);
    for (const server of servers) server.close();
    // Only remove the socket if it is still the one we bound. Unconditional
    // unlink meant a daemon exiting slowly during an upgrade deleted its own
    // *replacement's* socket on the way out, leaving a healthy daemon that
    // nothing could reach and a client stuck reconnecting to nothing.
    try {
      if (socketIsFile && boundIno !== null && fs.statSync(socketPath).ino === boundIno) {
        fs.unlinkSync(socketPath);
      }
    } catch {
      // already gone
    }
    releaseLock();
    // Queue whatever was mid-turn BEFORE disposing, or closing the query
    // destroys the only evidence that work was in progress.
    let parked = 0;
    // What can go on without this process does, and the next one takes it up.
    const goingOn = [...sessions.values()].filter((s) => s.portable);
    if (goingOn.length) {
      logLine(`leaving ${goingOn.length} chat(s) running for the next daemon`);
      try {
        fs.writeFileSync(leftPath, JSON.stringify(goingOn.filter(({ activity: a }) => a.running || a.agents > 0 || a.background > 0).map((s) => s.meta.id)));
      } catch (err) {
        logLine(`could not note them down: ${String(err)}`);
      }
    }
    for (const session of sessions.values()) if (!goingOn.includes(session) && session.parkForRestart()) parked++;
    if (parked) logLine(`queued ${parked} in-flight turn(s) to continue after restart`);
    // Give SDK teardown a bounded moment: exiting immediately after dispose()
    // skipped it entirely and orphaned `claude` children on every kill cycle.
    for (const f of [`${process.pid}.sock`, `${process.pid}.http.sock`]) fs.rmSync(path.join(heldDir, f), { force: true });
    void Promise.allSettled([...sessions.values()].map((s) => (goingOn.includes(s) ? s.leave() : s.dispose()))).then(finish);
    setTimeout(finish, SHUTDOWN_GRACE_MS).unref();
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

void start();
