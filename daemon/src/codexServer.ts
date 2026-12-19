// Codex on this server: where its binary is, installing it, and asking a short
// lived `codex app-server` about an account (signed in? limits? models?), plus
// ChatGPT device-code sign-in.
//
// Every account is a CODEX_HOME: the default is ~/.codex, named ones live in
// ~/.codex-accounts/<name>. Codex keeps its login there (auth.json), so one
// app-server started with CODEX_HOME=<dir> speaks for exactly that account.
//
// Nothing here logs what Codex answers beyond the plan and the percentages:
// its account reply names the person, and auth.json holds live tokens.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import type { CodexLimit, CodexLogin, CodexStatus, EffortLevel, EngineModel } from '@claude-persist/shared';
import { DEFAULT_ACCOUNT_NAME } from './accounts.js';
import { accountKey } from './rotation.js';

/** The Codex release installed when the server has none. */
export const CODEX_VERSION = '0.179.0';
/** How long a reading of an account (`account/read` + `account/rateLimits/read`) is believed. */
export const CODEX_STATUS_TTL_MS = 5 * 60_000;
/** One app-server request may take this long; the limits read is a network call. */
const REQUEST_TIMEOUT_MS = 30_000;
/** An abandoned sign-in holds a process; not for ever. (Device codes last 15 minutes.) */
const LOGIN_ABANDON_MS = 16 * 60_000;
/** `npm i` of the package and its ~400 MB platform binary. */
const INSTALL_TIMEOUT_MS = 10 * 60_000;

/** Where installCodex puts Codex: ~/.claude-persist/codex. */
export function codexInstallDir(home = os.homedir()): string {
  return path.join(home, '.claude-persist', 'codex');
}

function isExec(p: string): boolean {
  try {
    fs.accessSync(p, fs.constants.X_OK);
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

/**
 * The codex binary: CLAUDE_PERSIST_CODEX (a setting, or a test's fake), else
 * the first `codex` on PATH, else the one installCodex put under
 * ~/.claude-persist/codex.
 */
export function codexBinary(env: NodeJS.ProcessEnv = process.env, home = os.homedir()): string | null {
  const chosen = env.CLAUDE_PERSIST_CODEX?.trim();
  if (chosen) return isExec(chosen) ? chosen : null;
  for (const dir of (env.PATH ?? '').split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, process.platform === 'win32' ? 'codex.cmd' : 'codex');
    if (isExec(candidate)) return candidate;
  }
  const installed = path.join(codexInstallDir(home), 'node_modules', '.bin', 'codex');
  return isExec(installed) ? installed : null;
}

/** The CODEX_HOME an account runs with: its own dir, or ~/.codex for the default. */
export function codexHomeOf(configDir: string | null, home = os.homedir()): string {
  return configDir ?? path.join(home, '.codex');
}

/** How to start `codex app-server` for an account; null when Codex is not installed. */
export interface CodexCommand {
  command: string;
  args: string[];
  env: NodeJS.ProcessEnv;
}

export function codexAppServerCommand(
  configDir: string | null,
  bin: string | null = codexBinary(),
  home = os.homedir(),
  baseEnv: NodeJS.ProcessEnv = process.env,
): CodexCommand | null {
  if (!bin) return null;
  return { command: bin, args: ['app-server'], env: { ...baseEnv, CODEX_HOME: codexHomeOf(configDir, home) } };
}

// ---------- mapping Codex's answers ----------------------------------------

interface RateLimitWindow {
  usedPercent?: unknown;
  windowDurationMins?: unknown;
  resetsAt?: unknown;
}

/** 300 min is the 5-hour window, 10080 the weekly one; anything else is named by its length. */
export function codexWindowName(mins: number | null | undefined): { window: string; label: string } {
  if (mins === 300) return { window: 'five_hour', label: '5 hour limit' };
  if (mins === 10080) return { window: 'weekly', label: 'Weekly limit' };
  if (typeof mins !== 'number' || !Number.isFinite(mins)) return { window: 'unknown', label: 'Usage limit' };
  const label = mins % 1440 === 0 ? `${mins / 1440} day limit` : mins % 60 === 0 ? `${mins / 60} hour limit` : `${mins} minute limit`;
  return { window: `minutes_${mins}`, label };
}

/** An `account/rateLimits/read` snapshot as our limits: primary then secondary, resets in epoch ms. */
export function codexLimitsFrom(snapshot: unknown): CodexLimit[] {
  const snap = snapshot as { primary?: RateLimitWindow | null; secondary?: RateLimitWindow | null } | null | undefined;
  const out: CodexLimit[] = [];
  for (const w of [snap?.primary, snap?.secondary]) {
    if (!w || typeof w.usedPercent !== 'number' || !Number.isFinite(w.usedPercent)) continue;
    const { window, label } = codexWindowName(typeof w.windowDurationMins === 'number' ? w.windowDurationMins : null);
    const resetsAt = typeof w.resetsAt === 'number' && Number.isFinite(w.resetsAt) ? w.resetsAt * 1000 : null;
    out.push({ window, label, usedPercent: Math.max(0, Math.min(100, w.usedPercent)), resetsAt });
  }
  return out;
}

const EFFORT_ORDER: readonly EffortLevel[] = ['low', 'medium', 'high', 'xhigh', 'max'];

/** A Codex reasoning effort as ours: 'minimal' and 'none' fold into low; ones we have no name for are dropped. */
export function codexEffort(effort: unknown): EffortLevel | null {
  if (typeof effort !== 'string') return null;
  const e = effort.toLowerCase();
  if (e === 'minimal' || e === 'none') return 'low';
  return (EFFORT_ORDER as readonly string[]).includes(e) ? (e as EffortLevel) : null;
}

/** `model/list`'s data as EngineModel rows: visible models, default first, efforts mapped. */
export function codexModelsFrom(data: unknown): EngineModel[] {
  if (!Array.isArray(data)) return [];
  const rows = data as Array<{
    id?: unknown;
    model?: unknown;
    displayName?: unknown;
    hidden?: unknown;
    isDefault?: unknown;
    supportedReasoningEfforts?: Array<{ reasoningEffort?: unknown }> | null;
  }>;
  const visible = rows.filter((m) => m && m.hidden !== true && (typeof m.model === 'string' || typeof m.id === 'string'));
  visible.sort((a, b) => Number(b.isDefault === true) - Number(a.isDefault === true));
  return visible.map((m) => {
    const value = String(typeof m.model === 'string' ? m.model : m.id);
    const efforts = new Set<EffortLevel>();
    for (const opt of m.supportedReasoningEfforts ?? []) {
      const e = codexEffort(opt?.reasoningEffort);
      if (e) efforts.add(e);
    }
    return {
      value,
      displayName: typeof m.displayName === 'string' && m.displayName ? m.displayName : value,
      effortLevels: EFFORT_ORDER.filter((e) => efforts.has(e)),
    };
  });
}

// ---------- a short-lived app-server ---------------------------------------

export interface CodexRpc {
  request<T = unknown>(method: string, params?: unknown): Promise<T>;
  /** Notifications Codex sends (method, params). */
  onNotification(handler: (method: string, params: unknown) => void): void;
  /** Called once when the process ends, for whatever reason. */
  onExit(handler: () => void): void;
  close(): void;
}

/** Start `codex app-server` for one CODEX_HOME and do the initialize handshake. */
export type CodexSpawner = (bin: string, codexHome: string) => Promise<CodexRpc>;

/** Kill a child for sure: TERM now, KILL if it is still there in a moment. */
function killHard(child: ChildProcessWithoutNullStreams): void {
  if (child.exitCode !== null || child.signalCode !== null) return;
  try {
    child.kill('SIGTERM');
  } catch {
    return;
  }
  const t = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill('SIGKILL');
      } catch {
        // gone
      }
    }
  }, 2000);
  t.unref();
}

export const spawnCodexAppServer: CodexSpawner = async (bin, codexHome) => {
  fs.mkdirSync(codexHome, { recursive: true });
  const child = spawn(bin, ['app-server'], {
    cwd: os.homedir(),
    env: { ...process.env, CODEX_HOME: codexHome },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let buf = '';
  let nextId = 1;
  let exited = false;
  const waiting = new Map<number, { resolve(v: unknown): void; reject(e: Error): void; timer: NodeJS.Timeout }>();
  const notify: Array<(method: string, params: unknown) => void> = [];
  const exits: Array<() => void> = [];
  const failAll = (why: string): void => {
    for (const [, w] of waiting) {
      clearTimeout(w.timer);
      w.reject(new Error(why));
    }
    waiting.clear();
  };
  child.stdout.on('data', (chunk: Buffer) => {
    buf += chunk.toString('utf8');
    let i: number;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      let msg: { id?: unknown; method?: unknown; params?: unknown; result?: unknown; error?: { message?: unknown } };
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (typeof msg.id === 'number' && waiting.has(msg.id) && msg.method === undefined) {
        const w = waiting.get(msg.id)!;
        waiting.delete(msg.id);
        clearTimeout(w.timer);
        if (msg.error) w.reject(new Error(String(msg.error.message ?? 'Codex refused the request')));
        else w.resolve(msg.result);
      } else if (typeof msg.method === 'string' && msg.id === undefined) {
        for (const h of notify) h(msg.method, msg.params);
      } else if (typeof msg.method === 'string') {
        // A request from the server (approvals etc.): nothing here asks for any; refuse it.
        child.stdin.write(`${JSON.stringify({ id: msg.id, error: { code: -32601, message: 'not supported' } })}\n`);
      }
    }
  });
  child.stderr.on('data', () => undefined);
  child.stdin.on('error', () => undefined);
  const onGone = (): void => {
    if (exited) return;
    exited = true;
    failAll('Codex stopped');
    for (const h of exits) h();
  };
  child.on('exit', onGone);
  child.on('error', onGone);
  const rpc: CodexRpc = {
    request<T>(method: string, params: unknown = {}): Promise<T> {
      if (exited) return Promise.reject(new Error('Codex stopped'));
      const id = nextId++;
      return new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => {
          waiting.delete(id);
          reject(new Error(`Codex did not answer ${method}`));
        }, REQUEST_TIMEOUT_MS);
        waiting.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
        child.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
      });
    },
    onNotification(handler) {
      notify.push(handler);
    },
    onExit(handler) {
      if (exited) handler();
      else exits.push(handler);
    },
    close() {
      failAll('closed');
      try {
        child.stdin.end();
      } catch {
        // gone
      }
      killHard(child);
    },
  };
  try {
    await rpc.request('initialize', {
      clientInfo: { name: 'claude_persist', title: 'claude-persist', version: '1' },
      capabilities: { experimentalApi: true, requestAttestation: false },
    });
    child.stdin.write(`${JSON.stringify({ method: 'initialized' })}\n`);
  } catch (err) {
    rpc.close();
    throw err;
  }
  return rpc;
};

/** Run `fn` against a fresh app-server for this home, and always stop it after. */
async function withAppServer<T>(spawner: CodexSpawner, bin: string, codexHome: string, fn: (rpc: CodexRpc) => Promise<T>): Promise<T> {
  const rpc = await spawner(bin, codexHome);
  try {
    return await fn(rpc);
  } finally {
    rpc.close();
  }
}

// ---------- reading an account ---------------------------------------------

/** What `account/read` + `account/rateLimits/read` said about one CODEX_HOME. */
export async function readCodexAccount(
  spawner: CodexSpawner,
  bin: string,
  codexHome: string,
  now: () => number = Date.now,
): Promise<CodexStatus> {
  return withAppServer(spawner, bin, codexHome, async (rpc) => {
    const read = await rpc.request<{ account?: { type?: string; email?: string | null; planType?: string | null } | null }>(
      'account/read',
      {},
    );
    const account = read?.account;
    if (!account || account.type !== 'chatgpt') {
      return { installed: true, signedIn: false, email: null, plan: null, limits: [], at: now() };
    }
    let limits: CodexLimit[] = [];
    let plan = account.planType ?? null;
    try {
      const rl = await rpc.request<{ rateLimits?: { planType?: string | null } }>('account/rateLimits/read', {
        excludeResetCreditDetails: true,
      });
      limits = codexLimitsFrom(rl?.rateLimits);
      plan = rl?.rateLimits?.planType ?? plan;
    } catch {
      // signed in, limits unknown this time
    }
    return { installed: true, signedIn: true, email: account.email ?? null, plan, limits, at: now() };
  });
}

/**
 * Codex's state per account, read through a short-lived app-server and believed
 * for a few minutes. Concurrent reads of one account share one process.
 */
export class CodexState {
  private readonly byAccount = new Map<string, CodexStatus>();
  private readonly reading = new Map<string, Promise<CodexStatus>>();
  private models: EngineModel[] | null = null;
  private modelsReading: Promise<EngineModel[]> | null = null;

  constructor(
    private readonly bin: () => string | null,
    private readonly homeOf: (configDir: string | null) => string = (d) => codexHomeOf(d),
    private readonly spawner: CodexSpawner = spawnCodexAppServer,
    private readonly now: () => number = Date.now,
  ) {}

  get installed(): boolean {
    return this.bin() !== null;
  }

  cachedFor(configDir: string | null): CodexStatus | null {
    return this.byAccount.get(accountKey(configDir)) ?? null;
  }

  /** Installed and signed in on any account, as last read. */
  get available(): boolean {
    for (const st of this.byAccount.values()) if (st.installed && st.signedIn) return true;
    return false;
  }

  forget(configDir?: string | null): void {
    if (configDir === undefined) this.byAccount.clear();
    else this.byAccount.delete(accountKey(configDir));
  }

  readFor(configDir: string | null, force = false): Promise<CodexStatus> {
    const key = accountKey(configDir);
    const cached = this.byAccount.get(key);
    if (!force && cached && cached.at !== null && this.now() - cached.at < CODEX_STATUS_TTL_MS) return Promise.resolve(cached);
    const inflight = this.reading.get(key);
    if (inflight) return inflight;
    const p = (async (): Promise<CodexStatus> => {
      const bin = this.bin();
      let status: CodexStatus;
      if (!bin) status = { installed: false, signedIn: false, email: null, plan: null, limits: [], at: this.now() };
      else {
        try {
          status = await readCodexAccount(this.spawner, bin, this.homeOf(configDir), this.now);
        } catch {
          // Could not ask: keep what we knew rather than call a signed-in account
          // signed out, and with nothing known, remember nothing.
          if (cached) return cached;
          return { installed: true, signedIn: false, email: null, plan: null, limits: [], at: null };
        }
      }
      this.byAccount.set(key, status);
      return status;
    })().finally(() => this.reading.delete(key));
    this.reading.set(key, p);
    return p;
  }

  get cachedModels(): EngineModel[] {
    return this.models ?? [];
  }

  rememberModels(models: EngineModel[]): boolean {
    if (!models.length) return false;
    const changed = JSON.stringify(models) !== JSON.stringify(this.models);
    this.models = models;
    return changed;
  }

  /** `model/list` (it answers without a login). */
  listModels(configDir: string | null = null): Promise<EngineModel[]> {
    if (this.models) return Promise.resolve(this.models);
    if (this.modelsReading) return this.modelsReading;
    const bin = this.bin();
    if (!bin) return Promise.reject(new Error('Codex is not installed on this server.'));
    this.modelsReading = withAppServer(this.spawner, bin, this.homeOf(configDir), async (rpc) => {
      const rows: unknown[] = [];
      let cursor: string | null = null;
      for (let page = 0; page < 10; page++) {
        const r: { data?: unknown[]; nextCursor?: string | null } = await rpc.request('model/list', cursor ? { cursor } : {});
        rows.push(...(r?.data ?? []));
        cursor = r?.nextCursor ?? null;
        if (!cursor) break;
      }
      return codexModelsFrom(rows);
    })
      .then((models) => {
        if (models.length) this.models = models;
        return models;
      })
      .finally(() => {
        this.modelsReading = null;
      });
    return this.modelsReading;
  }
}

// ---------- installing ------------------------------------------------------

export type Installer = (prefix: string, spec: string) => Promise<void>;

/**
 * `npm i --prefix <prefix> <spec>`: with CLAUDE_PERSIST_NPM when set (a test's
 * stand-in), else the npm beside this node, else the one on PATH.
 */
export const npmInstall: Installer = (prefix, spec) =>
  new Promise((resolve, reject) => {
    fs.mkdirSync(prefix, { recursive: true });
    const beside = path.join(path.dirname(process.execPath), process.platform === 'win32' ? 'npm.cmd' : 'npm');
    const npm = process.env.CLAUDE_PERSIST_NPM?.trim() || (isExec(beside) ? beside : 'npm');
    execFile(
      npm,
      ['i', '--prefix', prefix, '--no-audit', '--no-fund', '--loglevel=error', spec],
      { timeout: INSTALL_TIMEOUT_MS, maxBuffer: 4 << 20, cwd: prefix },
      (err, _stdout, stderr) => {
        if (err) reject(new Error(`Installing Codex failed: ${String(stderr || err.message).trim().split('\n').slice(-3).join(' ')}`));
        else resolve();
      },
    );
  });

/** Install Codex once, however many ask at the same time. */
export class CodexInstaller {
  private running: Promise<void> | null = null;

  constructor(
    private readonly bin: () => string | null,
    private readonly prefix: string = codexInstallDir(),
    private readonly install: Installer = npmInstall,
    private readonly log: (m: string) => void = () => undefined,
  ) {}

  /** Resolves once Codex is there: at once when it already is. */
  ensure(): Promise<void> {
    if (this.bin()) return Promise.resolve();
    if (this.running) return this.running;
    this.log(`installing @openai/codex@${CODEX_VERSION} into ${this.prefix}`);
    this.running = this.install(this.prefix, `@openai/codex@${CODEX_VERSION}`)
      .then(() => {
        if (!this.bin()) throw new Error('Codex was installed but its binary is not where it should be.');
        this.log('codex installed');
      })
      .finally(() => {
        this.running = null;
      });
    return this.running;
  }
}

// ---------- signing in ------------------------------------------------------

interface PendingCodexLogin {
  name: string;
  configDir: string | null;
  rpc: CodexRpc;
  timer: NodeJS.Timeout;
}

/** A sign-in finished: `success` false when it failed or was cancelled. */
export type CodexLoginDone = (result: { name: string; configDir: string | null; success: boolean; error: string | null }) => void;

/**
 * ChatGPT device-code sign-in through `account/login/start`. The app-server
 * stays up until Codex says the login completed (it writes auth.json into
 * that CODEX_HOME), it is cancelled, or it is abandoned.
 */
export class CodexLogins {
  private readonly pending = new Map<string, PendingCodexLogin>();

  constructor(
    private readonly bin: () => string | null,
    private readonly dirs: { codexDir: string; accountsDir: string },
    private readonly onDone: CodexLoginDone,
    private readonly log: (m: string) => void = () => undefined,
    private readonly spawner: CodexSpawner = spawnCodexAppServer,
  ) {}

  get inProgress(): number {
    return this.pending.size;
  }

  async start(name: string = DEFAULT_ACCOUNT_NAME): Promise<CodexLogin> {
    const bin = this.bin();
    if (!bin) throw new Error('Codex is not installed on this server.');
    if (!/^[a-z0-9-]+$/.test(name)) throw new Error('Account name may use lowercase letters, digits and hyphens only');
    const configDir = name === DEFAULT_ACCOUNT_NAME ? null : path.join(this.dirs.accountsDir, name);
    const home = configDir ?? this.dirs.codexDir;
    fs.mkdirSync(home, { recursive: true });
    const rpc = await this.spawner(bin, home);
    let started: { type?: string; loginId?: string; verificationUrl?: string; userCode?: string };
    const early: Array<{ loginId: unknown; success: boolean; error: string | null }> = [];
    rpc.onNotification((method, params) => {
      if (method !== 'account/login/completed') return;
      const p = params as { loginId?: unknown; success?: unknown; error?: unknown };
      const done = { loginId: p?.loginId, success: p?.success === true, error: typeof p?.error === 'string' ? p.error : null };
      if (typeof done.loginId === 'string' && this.pending.has(done.loginId)) this.finish(done.loginId, done.success, done.error);
      else early.push(done);
    });
    try {
      started = await rpc.request('account/login/start', { type: 'chatgptDeviceCode' });
    } catch (err) {
      rpc.close();
      throw new Error(`Codex did not start a sign-in: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (!started?.loginId || !started.verificationUrl || !started.userCode) {
      rpc.close();
      throw new Error('Codex did not offer a sign-in code.');
    }
    const loginId = started.loginId;
    const timer = setTimeout(() => this.finish(loginId, false, 'abandoned'), LOGIN_ABANDON_MS);
    timer.unref();
    this.pending.set(loginId, { name, configDir, rpc, timer });
    rpc.onExit(() => {
      if (this.pending.has(loginId)) this.finish(loginId, false, 'Codex stopped');
    });
    this.log(`codex login ${loginId} (${name}) started`);
    const already = early.find((d) => d.loginId === loginId || d.loginId === null);
    if (already) this.finish(loginId, already.success, already.error);
    return { loginId, url: started.verificationUrl, userCode: started.userCode };
  }

  cancel(loginId: string): void {
    const entry = this.pending.get(loginId);
    if (!entry) return;
    void entry.rpc.request('account/login/cancel', { loginId }).catch(() => undefined);
    this.finish(loginId, false, 'cancelled');
  }

  /** Stop every sign-in in progress (daemon shutdown). */
  cancelAll(): void {
    for (const id of [...this.pending.keys()]) this.cancel(id);
  }

  private finish(loginId: string, success: boolean, error: string | null): void {
    const entry = this.pending.get(loginId);
    if (!entry) return;
    this.pending.delete(loginId);
    clearTimeout(entry.timer);
    // Let a cancel request reach Codex before the process goes.
    setTimeout(() => entry.rpc.close(), success ? 0 : 200).unref();
    this.log(`codex login ${loginId} (${entry.name}) ${success ? 'signed in' : `ended: ${error ?? 'failed'}`}`);
    this.onDone({ name: entry.name, configDir: entry.configDir, success, error });
  }
}
