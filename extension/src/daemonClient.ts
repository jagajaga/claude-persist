import * as net from 'net';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawn } from 'child_process';
import type {
  AccountInfo,
  Attachment,
  ClaudeSessionCandidate,
  CodexAccountInfo,
  CodexLogin,
  CodexStatus,
  EffortLevel,
  Engine,
  EngineModel,
  GeminiAccountInfo,
  GeminiStatus,
  HelloResult,
  ModelDescriptor,
  PermissionMode,
  PersistedEvent,
  ActiveAgent,
  LoginStarted,
  McpPanel,
  McpSignIn,
  UsageSnapshot,
  Request,
  ServerMessage,
  SessionInfo,
} from '@claude-persist/shared';

const baseDir = path.join(os.homedir(), '.claude-persist');

/**
 * Must match daemon/src/paths.ts exactly — the two processes meet here and
 * nowhere else. Windows has no unix domain socket in the filesystem, so the
 * endpoint is a named pipe, keyed by home directory for the same reason the
 * unix path lives under a per-user directory.
 */
function pipeSuffix(home: string): string {
  let hash = 0;
  for (let i = 0; i < home.length; i++) hash = (Math.imul(hash, 31) + home.charCodeAt(i)) >>> 0;
  return hash.toString(36);
}

const socketPath =
  process.platform === 'win32'
    ? `\\\\.\\pipe\\claude-persist-${pipeSuffix(os.homedir())}`
    : path.join(baseDir, 'daemon.sock');

// Keep in sync with PROTOCOL_VERSION in shared/src/protocol.ts (the shared
// package is ESM, so the constant can't be require()d from this CJS module).
// protocolVersion.test.ts asserts the two stay equal — desyncing them makes
// the extension kill every daemon it spawns.
const EXPECTED_PROTOCOL = 33;

/** How long to wait for a reply before treating the daemon as wedged. */
const REQUEST_TIMEOUT_MS = 30_000;
/** MCP actions wait on Claude Code, and a sign-in on a reconnect after it: each up to 30 s in the daemon. */
const MCP_TIMEOUT_MS = 75_000;
/** The handshake is the first thing sent; a wedged daemon shouldn't cost 30s per retry. */
/** How often a deferred upgrade asks whether the machine has gone quiet. */
const IDLE_POLL_MS = 30_000;
/**
 * How long an upgrade waits for a quiet moment before going ahead anyway. A
 * turn still running after this is stuck rather than working, and a stuck turn
 * is exactly the kind of thing the newer build may fix.
 */
const UPGRADE_DEFER_LIMIT_MS = 2 * 60 * 60_000;

/** How the daemon hands over to a newer one (HANDOVER in daemon/src/handover.ts). */
const HANDOVER = 1;
/** How long a newer daemon has to take over before the older is stopped instead. */
const TAKEOVER_MS = 8_000;

const HELLO_TIMEOUT_MS = 5_000;
/** Total budget for connect(), including killing and replacing an outdated daemon. */
const CONNECT_ATTEMPTS = 40;
const CONNECT_RETRY_MS = 250;

/** Omit that distributes over a union (plain Omit collapses union members). */
type DistributiveOmit<T, K extends keyof T> = T extends unknown ? Omit<T, K> : never;

/**
 * The running daemon speaks a newer protocol than this extension build. Not
 * retryable: this window is the stale one, and killing the daemon to "fix" it
 * is exactly the behaviour that made two windows fight.
 */
class DaemonTooNewError extends Error {
  constructor(theirs: number, ours: number) {
    super(
      `Daemon is newer (protocol ${theirs} > ${ours}) — update this window's extension and reload`,
    );
    this.name = 'DaemonTooNewError';
  }
}

/**
 * The outdated daemon exists but refuses to die — a different uid owns it
 * (shared home directory, or a container restart that recycled its pid).
 * Retrying just re-sends SIGTERM 40 times and then reports a generic failure,
 * so stop and say something the user can act on.
 */
class DaemonUnkillableError extends Error {
  constructor(pid: number) {
    super(
      `An outdated claude-persist daemon (pid ${pid}) is running and could not be stopped — ` +
        `it may belong to another user. Stop it manually (kill ${pid}) and reload the window.`,
    );
    this.name = 'DaemonUnkillableError';
  }
}

const delay = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/**
 * Why the running daemon needs replacing, or null if it's fine.
 *
 * The protocol number alone was never sufficient. Versions 0.7.26 through
 * 0.7.29 all spoke protocol 16, so those upgrades deliberately kept the running
 * daemon alive — but VS Code installs each version into its own directory and
 * deletes the old one, and the daemon runs `<extensionPath>/daemon/dist/main.js`
 * with the Agent SDK, and the native `claude` binary it spawns lazily per turn,
 * bundled beside it. Such a daemon stays up and answers `hello` perfectly while
 * every actual message fails, because the code it needs is gone from disk.
 *
 * Exported for tests; the deliberate narrowness is the interesting part.
 */
/** -1, 0, 1 for a.b.c version strings; unparseable sorts as equal. */
export function compareVersions(a: string, b: string): number {
  const parts = (v: string): number[] => v.split('.').map((n) => Number.parseInt(n, 10) || 0);
  const [x, y] = [parts(a), parts(b)];
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const diff = (x[i] ?? 0) - (y[i] ?? 0);
    if (diff !== 0) return diff < 0 ? -1 : 1;
  }
  return 0;
}

export interface Staleness {
  reason: string;
  /**
   * True when this daemon cannot be used at all and must go now; false when it
   * still works and is merely out of date, which can wait for a quiet moment.
   */
  urgent: boolean;
}

export function stalenessOf(
  info: HelloResult,
  expectedProtocol: number,
  ourVersion: string | null = null,
): Staleness | null {
  if (info.protocolVersion !== expectedProtocol) {
    // Nothing can be deferred here: the extension cannot speak this daemon's
    // wire format, so waiting for a quiet moment would mean waiting forever
    // with no working connection in the meantime.
    return {
      reason: `Outdated daemon (protocol ${info.protocolVersion} vs ${expectedProtocol})`,
      urgent: true,
    };
  }
  if (info.entry && !fs.existsSync(info.entry)) {
    return { reason: `Daemon running from a deleted install (${info.entry})`, urgent: true };
  }
  // Only older, never merely different: two windows on different builds would
  // otherwise kill each other's daemon forever. Older loses, so this converges
  // on the newest build rather than oscillating.
  if (ourVersion && info.version && compareVersions(info.version, ourVersion) < 0) {
    // It speaks the same protocol, so it works; it is only missing fixes.
    // Replacing it mid-turn throws away whatever the model was part-way
    // through, so this one waits until nothing is running.
    return {
      reason: `Daemon from an older build (${info.version} vs ${ourVersion})`,
      urgent: false,
    };
  }
  return null;
}

/** The reason alone, for callers that do not care whether it can wait. */
export function stalenessReason(
  info: HelloResult,
  expectedProtocol: number,
  ourVersion: string | null = null,
): string | null {
  return stalenessOf(info, expectedProtocol, ourVersion)?.reason ?? null;
}


/** Is anything currently accepting connections on the socket? */
function socketAlive(): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = net.connect(socketPath);
    const settle = (alive: boolean): void => {
      probe.destroy();
      resolve(alive);
    };
    probe.once('connect', () => settle(true));
    probe.once('error', () => settle(false));
  });
}

export interface AttachResult {
  info: SessionInfo;
  events: PersistedEvent[];
  /** True when the replay was capped and older events exist on disk. */
  hasEarlier?: boolean;
}

type PushHandler = {
  onEvent(sessionId: string, event: PersistedEvent): void;
  onDelta(sessionId: string, text: string): void;
  /** Claude's thinking as it streams. Optional, so older handlers need not care. */
  onThinkingDelta?(sessionId: string, text: string): void;
  onAgents(sessionId: string, agents: ActiveAgent[]): void;
  onSessionsChanged(): void;
  onModels(models: ModelDescriptor[]): void;
  onRateLimits(usage: UsageSnapshot): void;
  onAccounts(accounts: AccountInfo[]): void;
  onGeminiAccounts?(accounts: GeminiAccountInfo[]): void;
  onCodexAccounts?(accounts: CodexAccountInfo[]): void;
  onDisconnect(): void;
};

/**
 * Thin request/response + push client over the daemon's unix socket.
 * The extension host runs on the server (code-server), so the socket is local.
 */
export class DaemonClient {
  private socket: net.Socket | null = null;
  /** Set by the detached child's 'error' event, which no retry would ever reveal. */
  private lastSpawnError: Error | null = null;
  private nextId = 1;
  private pending = new Map<number, { resolve(v: unknown): void; reject(e: Error): void }>();
  private handler: PushHandler;
  private daemonEntry: string;
  /** This extension's version, handed to the daemon so upgrades can be seen. */
  private version: string | null;

  constructor(daemonEntry: string, handler: PushHandler, version: string | null = null) {
    this.daemonEntry = daemonEntry;
    this.handler = handler;
    this.version = version;
  }

  get connected(): boolean {
    return this.socket !== null && !this.socket.destroyed;
  }

  async connect(): Promise<void> {
    let lastError: unknown;
    for (let attempt = 0; attempt < CONNECT_ATTEMPTS; attempt++) {
      try {
        await this.tryConnect();
        await this.verifyProtocol();
        return;
      } catch (err) {
        // Neither of these gets better by trying again: the first means this
        // window is the stale one, the second that we can't stop the daemon at
        // all. Both need the user, so surface them immediately.
        if (err instanceof DaemonTooNewError || err instanceof DaemonUnkillableError) throw err;
        lastError = err;
        // A handshake can fail with the socket still open and wired (a daemon
        // so old it answers 'hello' with "unknown op"). The next tryConnect
        // would overwrite this.socket and orphan this one, so drop it here —
        // field first, so onGone doesn't read it as a real disconnect.
        const stale = this.socket;
        this.socket = null;
        stale?.destroy();
      }
      // Spawn on every attempt where nothing is listening, not just once up
      // front. Spawning once lost a race: if an outdated daemon's shutdown
      // outlasted our wait, the replacement's single-instance probe still saw
      // the old socket, exited as "daemon already running", and *then* the old
      // daemon unlinked the socket on its way out — leaving no daemon at all
      // and a retry loop that only ever reconnected. Redundant spawns are
      // harmless: that same probe makes a second daemon exit(0) immediately.
      if (!(await socketAlive())) {
        try {
          await this.spawnDaemon();
        } catch (err) {
          lastError = err; // e.g. daemon not built — keep the real reason
        }
      }
      await delay(CONNECT_RETRY_MS);
    }
    const cause = this.lastSpawnError ?? lastError;
    throw new Error(
      `Could not start claude-persist daemon: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
  }

  /**
   * Kill and replace a daemon speaking an older protocol (left over from a
   * previous extension version). Sessions themselves survive this: transcripts
   * and SDK session ids are on disk, and the new daemon resumes them.
   */
  private async verifyProtocol(): Promise<void> {
    const info = await this.request<HelloResult>(
      { op: 'hello', protocolVersion: EXPECTED_PROTOCOL },
      HELLO_TIMEOUT_MS,
    );
    const outdated = this.staleness(info);
    if (!outdated) {
      this.stopIdleWatch();
      return;
    }
    // It can hand over without a chat noticing: no need to wait or to stop it.
    if (info.handover === HANDOVER && info.protocolVersion <= EXPECTED_PROTOCOL && this.startTakeover(info.pid)) {
      if (!outdated.urgent) {
        // Still on the old one by then: it is replaced when nothing runs.
        setTimeout(() => {
          void this.serving().then((pid) => {
            if (pid === info.pid) this.deferUpgrade(outdated.reason, info.pid);
          });
        }, TAKEOVER_MS).unref();
        return;
      }
      const old = this.socket;
      this.socket = null;
      old?.destroy();
      throw new Error(`${outdated.reason} — updating`);
    }
    // Out of date but still usable: let the running turns finish first.
    if (!outdated.urgent) {
      let busy = false;
      try {
        busy = await this.anySessionRunning();
      } catch {
        busy = false; // if it cannot answer, treat it as idle and replace it
      }
      if (busy) {
        this.deferUpgrade(outdated.reason, info.pid);
        return;
      }
    }
    const reason = outdated.reason;
    // Clear the field *before* destroying: 'close' fires asynchronously, and
    // onGone only reports a disconnect for the socket it still believes is
    // current. Dropping it first keeps our own deliberate teardown from
    // firing onDisconnect and starting a reconnect that competes with the
    // connect() loop below.
    const stale = this.socket;
    this.socket = null;
    stale?.destroy();
    // Newest wins. Killing on ANY mismatch made two windows on different
    // extension versions murder each other's daemon in a loop (observed at
    // sub-second cadence in the daemon log) — and while they fought, nothing
    // could connect to the socket at all.
    if (info.protocolVersion > EXPECTED_PROTOCOL) {
      throw new DaemonTooNewError(info.protocolVersion, EXPECTED_PROTOCOL);
    }
    try {
      process.kill(info.pid, 'SIGTERM');
    } catch (err) {
      // ESRCH just means it beat us to it. EPERM means we can't ever stop it,
      // and every retry from here is wasted — say so instead.
      if ((err as NodeJS.ErrnoException).code === 'EPERM') {
        throw new DaemonUnkillableError(info.pid);
      }
    }
    // No fixed sleep here: connect() polls the socket, so a slow shutdown
    // just costs another 250ms tick instead of racing a hardcoded deadline.
    throw new Error(`${reason} — restarting`);
  }

  private staleness(info: HelloResult): Staleness | null {
    return stalenessOf(info, EXPECTED_PROTOCOL, this.version);
  }

  /** Shared by every connection of this window: each reconnect makes a new client. */
  private static takeover: { pid: number; at: number } | null = null;

  /**
   * Start our version beside the one running; it takes over by itself and this
   * connection ends as in any disconnect. False when that was tried and the old
   * one is still the one answering: then it is replaced the old way.
   */
  private startTakeover(pid: number): boolean {
    const tried = DaemonClient.takeover;
    if (tried?.pid === pid) return Date.now() - tried.at < TAKEOVER_MS;
    DaemonClient.takeover = { pid, at: Date.now() };
    void this.spawnDaemon().catch((err: unknown) => {
      this.lastSpawnError = err instanceof Error ? err : new Error(String(err));
    });
    return true;
  }

  /** Set while an upgrade is waiting for every session to stop working. */
  private idleWatch: NodeJS.Timeout | null = null;

  /** The daemon this connection leads to now, which is not always the one it was made to. */
  private async serving(): Promise<number | null> {
    try {
      return (await this.request<HelloResult>({ op: 'hello', protocolVersion: EXPECTED_PROTOCOL }, HELLO_TIMEOUT_MS)).pid;
    } catch {
      return null;
    }
  }

  private async anySessionRunning(): Promise<boolean> {
    const sessions = await this.request<Array<{ status?: string; busy?: boolean }>>({
      op: 'listSessions',
    });
    // `busy` covers the sessions whose subagents are working while the session
    // itself reports idle; without it an upgrade would call the machine quiet
    // and take the daemon out from under them.
    return sessions.some((session) => session.busy || session.status === 'running');
  }

  /**
   * Hold an upgrade back until nothing is running.
   *
   * Replacing the daemon mid-turn does not lose the work -- the turn is parked
   * and resumed -- but it throws away whatever the model was part-way through,
   * and it does that to every session at once. A build that differs only by
   * version speaks the same protocol, so there is no hurry: keep using it, and
   * swap the moment the machine is quiet.
   *
   * Stopping the daemon is all this has to do. The socket closes with it, which
   * is an ordinary disconnect, and the reconnect that follows spawns the new
   * build through the path every other restart already uses.
   */
  private deferUpgrade(reason: string, pid: number): void {
    if (this.idleWatch) return;
    const since = Date.now();
    this.idleWatch = setInterval(() => {
      void (async () => {
        let busy: boolean;
        try {
          busy = await this.anySessionRunning();
        } catch {
          return; // ask again next tick rather than act on a failed question
        }
        // A turn still running hours later is stuck rather than working, and a
        // stuck turn is exactly what a newer build may be carrying the fix for.
        if (busy && Date.now() - since < UPGRADE_DEFER_LIMIT_MS) return;
        const serving = await this.serving();
        if (serving === null) return;
        this.stopIdleWatch();
        // It handed over meanwhile, and may still be finishing chats.
        if (serving !== pid) return;
        try {
          process.kill(pid, 'SIGTERM');
        } catch {
          // gone already, or not ours to stop: either way stop watching
        }
      })();
    }, IDLE_POLL_MS);
    this.idleWatch.unref?.();
  }

  private stopIdleWatch(): void {
    if (this.idleWatch) {
      clearInterval(this.idleWatch);
      this.idleWatch = null;
    }
  }

  private tryConnect(): Promise<void> {
    return new Promise((resolve, reject) => {
      const socket = net.connect(socketPath);
      socket.once('connect', () => {
        this.socket = socket;
        this.wire(socket);
        resolve();
      });
      socket.once('error', reject);
    });
  }

  private async spawnDaemon(): Promise<void> {
    if (!fs.existsSync(this.daemonEntry)) {
      throw new Error(`Daemon entry not found: ${this.daemonEntry}`);
    }
    fs.mkdirSync(baseDir, { recursive: true });
    // The launcher takes over from a running older daemon, and runs ours from a
    // copy that outlives this extension's folder.
    const launcher = path.join(path.dirname(this.daemonEntry), 'launch.js');
    const child = spawn(process.execPath, [fs.existsSync(launcher) ? launcher : this.daemonEntry], {
      detached: true,
      stdio: 'ignore',
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    });
    // Without this listener a failure to spawn at all (bad execPath, EACCES,
    // ENOMEM) was an unhandled 'error' event on a detached child: invisible
    // here, and invisible in the daemon log too since the daemon never ran.
    // The reason is kept so connect()'s final error can name it.
    child.once('error', (err) => {
      this.lastSpawnError = err;
    });
    child.unref();
  }

  private wire(socket: net.Socket): void {
    let buffer = '';
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      let newline;
      while ((newline = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (!line.trim()) continue;
        try {
          this.dispatch(JSON.parse(line) as ServerMessage);
        } catch {
          // ignore malformed line
        }
      }
    });
    const onGone = (): void => {
      if (this.socket === socket) {
        this.socket = null;
        for (const p of this.pending.values()) p.reject(new Error('Daemon connection lost'));
        this.pending.clear();
        this.handler.onDisconnect();
      }
    };
    socket.on('close', onGone);
    socket.on('error', onGone);
  }

  private dispatch(message: ServerMessage): void {
    if ('kind' in message && message.kind === 'response') {
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      if (message.ok) pending.resolve(message.result);
      else pending.reject(new Error(message.error));
      return;
    }
    switch (message.kind) {
      case 'event':
        this.handler.onEvent(message.sessionId, message.event);
        break;
      case 'delta':
        this.handler.onDelta(message.sessionId, message.text);
        break;
      case 'thinking_delta':
        this.handler.onThinkingDelta?.(message.sessionId, message.text);
        break;
      case 'agents':
        this.handler.onAgents(message.sessionId, message.agents);
        break;
      case 'sessions_changed':
        this.handler.onSessionsChanged();
        break;
      case 'models':
        this.handler.onModels(message.models);
        break;
      case 'rateLimits':
        this.handler.onRateLimits(message.usage);
        break;
      case 'accounts':
        this.handler.onAccounts(message.accounts);
        break;
      case 'geminiAccounts':
        this.handler.onGeminiAccounts?.(message.accounts);
        break;
      case 'codexAccounts':
        this.handler.onCodexAccounts?.(message.accounts);
        break;
    }
  }

  /**
   * Every daemon op replies immediately — long-running work (a turn in
   * progress) reports back through pushes, not the response — so a reply that
   * never arrives means the daemon is wedged, not busy. Without a timeout that
   * wedged the whole extension host: connect()'s promise is cached by
   * ensureClient, so one unanswered `hello` left every later command awaiting
   * a reply that was never coming, with nothing surfaced to the user.
   */
  private request<T>(
    req: DistributiveOmit<Request, 'id'>,
    timeoutMs = REQUEST_TIMEOUT_MS,
  ): Promise<T> {
    const socket = this.socket;
    if (!socket || socket.destroyed) {
      return Promise.reject(new Error('Not connected to daemon'));
    }
    const id = this.nextId++;
    const promise = new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.delete(id)) return;
        reject(new Error(`Daemon did not respond to '${req.op}' within ${timeoutMs}ms`));
        // Drop the connection so the normal reconnect path takes over rather
        // than leaving a half-dead socket in place.
        socket.destroy();
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v: unknown) => {
          clearTimeout(timer);
          (resolve as (v: unknown) => void)(v);
        },
        reject: (e: Error) => {
          clearTimeout(timer);
          reject(e);
        },
      });
    });
    socket.write(`${JSON.stringify({ id, ...req })}\n`);
    return promise;
  }

  listSessions(): Promise<SessionInfo[]> {
    return this.request({ op: 'listSessions' });
  }

  createSession(cwd: string, title?: string, engine?: Engine): Promise<SessionInfo> {
    return this.request({ op: 'createSession', cwd, title, ...(engine && engine !== 'claude' ? { engine } : {}) });
  }

  /** Move a chat to another engine; its next message runs there. */
  setSessionEngine(sessionId: string, engine: Engine): Promise<SessionInfo> {
    return this.request({ op: 'setSessionEngine', sessionId, engine });
  }

  listGeminiModels(): Promise<EngineModel[]> {
    return this.request({ op: 'listGeminiModels' });
  }

  geminiStatus(): Promise<GeminiStatus> {
    return this.request({ op: 'geminiStatus' });
  }

  listGeminiAccounts(): Promise<GeminiAccountInfo[]> {
    return this.request({ op: 'listGeminiAccounts' });
  }

  setGeminiAccount(configDir: string | null): Promise<GeminiAccountInfo[]> {
    return this.request({ op: 'setGeminiAccount', configDir });
  }

  setSessionGeminiAccount(sessionId: string, configDir: string | null): Promise<SessionInfo> {
    return this.request({ op: 'setSessionGeminiAccount', sessionId, configDir });
  }

  startGeminiLogin(name?: string): Promise<LoginStarted> {
    return this.request({ op: 'startGeminiLogin', ...(name ? { name } : {}) });
  }

  finishGeminiLogin(loginId: string, code: string): Promise<GeminiStatus> {
    return this.request({ op: 'finishGeminiLogin', loginId, code }, 60_000);
  }

  cancelGeminiLogin(loginId: string): Promise<void> {
    return this.request({ op: 'cancelGeminiLogin', loginId });
  }

  listCodexModels(): Promise<EngineModel[]> {
    return this.request({ op: 'listCodexModels' });
  }

  codexStatus(): Promise<CodexStatus> {
    return this.request({ op: 'codexStatus' });
  }

  /** Install Codex on the server; it can take a while, so the reply gets longer than the usual wait. */
  installCodex(): Promise<CodexStatus> {
    return this.request({ op: 'installCodex' }, 180_000);
  }

  listCodexAccounts(): Promise<CodexAccountInfo[]> {
    return this.request({ op: 'listCodexAccounts' });
  }

  setCodexAccount(configDir: string | null): Promise<CodexAccountInfo[]> {
    return this.request({ op: 'setCodexAccount', configDir });
  }

  setSessionCodexAccount(sessionId: string, configDir: string | null): Promise<SessionInfo> {
    return this.request({ op: 'setSessionCodexAccount', sessionId, configDir });
  }

  setCodexAccountReserve(configDir: string | null, percent: number): Promise<CodexAccountInfo[]> {
    return this.request({ op: 'setCodexAccountReserve', configDir, percent });
  }

  /** Device-code sign-in: no name means the default ~/.codex. Done when a codexAccounts push shows it signed in. */
  startCodexLogin(name?: string): Promise<CodexLogin> {
    return this.request({ op: 'startCodexLogin', ...(name && name !== 'default' ? { name } : {}) });
  }

  cancelCodexLogin(loginId: string): Promise<void> {
    return this.request({ op: 'cancelCodexLogin', loginId });
  }

  attach(sessionId: string, sinceSeq: number, limit?: number): Promise<AttachResult> {
    return this.request({ op: 'attach', sessionId, sinceSeq, ...(limit ? { limit } : {}) });
  }

  detach(sessionId: string): Promise<void> {
    return this.request({ op: 'detach', sessionId });
  }

  sendMessage(sessionId: string, text: string, attachments?: Attachment[]): Promise<void> {
    return this.request({
      op: 'sendMessage',
      sessionId,
      text,
      ...(attachments && attachments.length ? { attachments } : {}),
    });
  }

  interrupt(sessionId: string): Promise<void> {
    return this.request({ op: 'interrupt', sessionId });
  }

  permission(
    sessionId: string,
    requestId: string,
    allow: boolean,
    message?: string,
    answers?: Record<string, string>,
  ): Promise<void> {
    return this.request({ op: 'permission', sessionId, requestId, allow, message, answers });
  }

  setPermissionMode(sessionId: string, mode: PermissionMode): Promise<void> {
    return this.request({ op: 'setPermissionMode', sessionId, mode });
  }

  setSessionOptions(
    sessionId: string,
    opts: { model?: string | null; effort?: EffortLevel | null },
  ): Promise<void> {
    return this.request({ op: 'setSessionOptions', sessionId, ...opts });
  }

  renameSession(sessionId: string, title: string): Promise<SessionInfo> {
    return this.request({ op: 'renameSession', sessionId, title });
  }

  listModels(): Promise<ModelDescriptor[]> {
    return this.request({ op: 'listModels' });
  }

  listRateLimits(): Promise<UsageSnapshot> {
    return this.request({ op: 'listRateLimits' });
  }

  listClaudeSessions(): Promise<ClaudeSessionCandidate[]> {
    return this.request({ op: 'listClaudeSessions' });
  }

  importClaudeSession(file: string): Promise<SessionInfo> {
    return this.request({ op: 'importClaudeSession', file });
  }

  deleteSession(sessionId: string): Promise<void> {
    return this.request({ op: 'deleteSession', sessionId });
  }

  /** Push VS Code settings the daemon acts on but cannot read for itself. */
  setOptions(opts: { switchAccountOnLimit?: boolean }): Promise<unknown> {
    return this.request({ op: 'setOptions', ...opts });
  }

  /** The chat's MCP servers, what /mcp shows in a terminal. */
  mcpServers(sessionId: string): Promise<McpPanel> {
    return this.request({ op: 'mcpServers', sessionId }, MCP_TIMEOUT_MS);
  }

  mcpReconnect(sessionId: string, server: string): Promise<McpPanel> {
    return this.request({ op: 'mcpReconnect', sessionId, server }, MCP_TIMEOUT_MS);
  }

  mcpSetEnabled(sessionId: string, server: string, enabled: boolean): Promise<McpPanel> {
    return this.request({ op: 'mcpSetEnabled', sessionId, server, enabled }, MCP_TIMEOUT_MS);
  }

  mcpSignIn(sessionId: string, server: string): Promise<McpSignIn> {
    return this.request({ op: 'mcpSignIn', sessionId, server }, MCP_TIMEOUT_MS);
  }

  mcpSignInCallback(sessionId: string, server: string, callbackUrl: string): Promise<McpPanel> {
    return this.request({ op: 'mcpSignInCallback', sessionId, server, callbackUrl }, MCP_TIMEOUT_MS);
  }

  mcpSignOut(sessionId: string, server: string): Promise<McpPanel> {
    return this.request({ op: 'mcpSignOut', sessionId, server }, MCP_TIMEOUT_MS);
  }

  stopAgent(sessionId: string, taskId: string): Promise<{ ok: boolean; error?: string }> {
    return this.request({ op: 'stopAgent', sessionId, taskId });
  }

  startLogin(name: string): Promise<LoginStarted> {
    return this.request({ op: 'startLogin', name });
  }

  submitLoginCode(loginId: string, code: string): Promise<{ ok: boolean; error?: string }> {
    return this.request({ op: 'submitLoginCode', loginId, code });
  }

  cancelLogin(loginId: string): Promise<void> {
    return this.request({ op: 'cancelLogin', loginId });
  }

  listAccounts(): Promise<AccountInfo[]> {
    return this.request({ op: 'listAccounts' });
  }

  setAccount(configDir: string | null): Promise<AccountInfo[]> {
    return this.request({ op: 'setAccount', configDir });
  }

  /** Move one chat to an account; every other chat stays where it is. */
  setSessionAccount(sessionId: string, configDir: string | null): Promise<SessionInfo> {
    return this.request({ op: 'setSessionAccount', sessionId, configDir });
  }

  dispose(): void {
    this.socket?.destroy();
    this.socket = null;
  }
}
