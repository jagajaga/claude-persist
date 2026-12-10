// Antigravity on this server: where its binary is, whether it is signed in,
// what quota is left, which models it offers, and signing it in.
//
// Nothing here logs what agy prints: its output names the Google account,
// and the login exchange carries a code that is as good as a password for a
// few minutes.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import type { EffortLevel, EngineModel, GeminiQuota, GeminiStatus } from '@claude-persist/shared';
import type { AcpCommand } from './acp.js';
import { DEFAULT_ACCOUNT_NAME } from './accounts.js';
import { geminiAccountEmail, shareGeminiConfig } from './geminiAccounts.js';
import { accountKey } from './rotation.js';

/** How long `agy usage` is believed. It is a network call to Google. */
export const GEMINI_STATUS_TTL_MS = 5 * 60_000;
const CLI_TIMEOUT_MS = 30_000;

/**
 * The agy binary: CLAUDE_PERSIST_AGY (set from the extension's setting), else
 * where Antigravity's installer puts it, else the first `agy` on PATH.
 */
export function agyBinary(env: NodeJS.ProcessEnv = process.env, home = os.homedir()): string | null {
  const isExec = (p: string): boolean => {
    try {
      fs.accessSync(p, fs.constants.X_OK);
      return fs.statSync(p).isFile();
    } catch {
      return false;
    }
  };
  const chosen = env.CLAUDE_PERSIST_AGY?.trim();
  if (chosen) return isExec(chosen) ? chosen : null;
  const installed = path.join(home, '.local', 'agy', 'agy');
  if (isExec(installed)) return installed;
  for (const dir of (env.PATH ?? '').split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, process.platform === 'win32' ? 'agy.exe' : 'agy');
    if (isExec(candidate)) return candidate;
  }
  return null;
}

/** `agy acp` (optionally isolated to `--gemini-dir`), ready to spawn; null when agy is not installed. */
export function agyAcpCommand(configDir: string | null = null, bin: string | null = agyBinary()): AcpCommand | null {
  if (!bin) return null;
  return { cmd: bin, args: ['acp', ...geminiDirArgs(configDir)] };
}

/**
 * How a named Google account is kept apart: `--gemini-dir <dir>` moves all of
 * agy's state, `antigravity-cli/` and its OAuth token included, under that
 * folder (checked against agy 1.5.28: an empty dir answers session/new with
 * "Authentication required" even while ~/.gemini is signed in). The default
 * account passes nothing, so agy uses ~/.gemini as it always has.
 */
export function geminiDirArgs(configDir: string | null): string[] {
  return configDir ? ['--gemini-dir', configDir] : [];
}

/**
 * The lines of `agy usage`: group, window, percent left, reset time (or
 * nothing), tab-separated. "Weekly Limit Remaining" reads as "Weekly Limit".
 */
export function parseUsage(text: string): GeminiQuota[] {
  const out: GeminiQuota[] = [];
  for (const line of text.split('\n')) {
    const cols = line.replace(/\r$/, '').split('\t');
    if (cols.length < 3) continue;
    const pct = /^(\d+(?:\.\d+)?)%$/.exec(cols[2].trim());
    if (!pct) continue;
    const reset = cols[3]?.trim() ? Date.parse(cols[3].trim()) : NaN;
    out.push({
      group: cols[0].trim(),
      window: cols[1].trim().replace(/\s+Remaining$/i, ''),
      remaining: Math.max(0, Math.min(100, Number(pct[1]))),
      resetsAt: Number.isFinite(reset) ? reset : null,
    });
  }
  return out;
}

/** Effort levels in display order; Antigravity lists them unsorted (High, XHigh, Medium, Low). */
export const GEMINI_EFFORT_ORDER: readonly EffortLevel[] = ['low', 'medium', 'high', 'xhigh', 'max'];

const EFFORT_SUFFIX = /^(.*)-(low|medium|high|xhigh|max)$/i;
const DISPLAY_EFFORT_SUFFIX = /\s*\((Low|Medium|High|XHigh|Extra|Max)\)\s*$/i;

/**
 * Split a flat Antigravity model id (`gemini-4-neon-high`) into its base model
 * and thinking level (`gemini-4-neon`, `high`). Models with no thinking suffix
 * (such as Orchestrators) come back unchanged with no effort.
 */
export function splitGeminiModelId(id: string): { model: string; effort?: EffortLevel } {
  const m = EFFORT_SUFFIX.exec(id);
  if (!m || !m[1]) return { model: id };
  return { model: m[1], effort: m[2].toLowerCase() as EffortLevel };
}

/** Claude models served inside Antigravity under Google's quota, not the user's Claude accounts. */
export function isAntigravityClaudeModel(id: string): boolean {
  return /^claude-/i.test(id);
}

/**
 * Group Antigravity's flat `(model, effort)` rows into one entry per base model
 * with its sorted `effortLevels` (empty when the model manages thinking itself,
 * as Orchestrators do). Claude models offered through Antigravity are marked
 * `· via Google` so they aren't mistaken for the user's own Claude accounts.
 */
export function groupGeminiModels(raw: ReadonlyArray<{ value: string; displayName: string }>): EngineModel[] {
  const byBase = new Map<string, { displayName: string; efforts: Set<EffortLevel> }>();
  for (const item of raw) {
    const id = item.value.trim();
    if (!id) continue;
    const { model, effort } = splitGeminiModelId(id);
    const rawName = (item.displayName || id).trim();
    let baseName = effort ? rawName.replace(DISPLAY_EFFORT_SUFFIX, '').trim() || model : rawName;
    if (isAntigravityClaudeModel(model) && !/via google$/i.test(baseName)) {
      baseName = `${baseName} · via Google`;
    }
    let entry = byBase.get(model);
    if (!entry) {
      entry = { displayName: baseName, efforts: new Set() };
      byBase.set(model, entry);
    }
    if (effort) entry.efforts.add(effort);
  }
  return [...byBase.entries()].map(([value, entry]) => ({
    value,
    displayName: entry.displayName,
    effortLevels: GEMINI_EFFORT_ORDER.filter((level) => entry.efforts.has(level)),
  }));
}

/** The lines of `agy models`: id, tab, name — grouped by base model with effortLevels. */
export function parseModels(text: string): EngineModel[] {
  const raw: Array<{ value: string; displayName: string }> = [];
  for (const line of text.split('\n')) {
    const cols = line.replace(/\r$/, '').split('\t');
    if (cols.length < 2 || !cols[0].trim() || /\s/.test(cols[0].trim())) continue;
    raw.push({ value: cols[0].trim(), displayName: cols[1].trim() || cols[0].trim() });
  }
  return groupGeminiModels(raw);
}

/** The signed-in Google account, from the file Antigravity keeps it in. */
export function geminiEmail(home = os.homedir()): string | null {
  return geminiAccountEmail(null, path.join(home, '.gemini'));
}

/** Run agy with these arguments; its output and whether it succeeded. */
export type AgyRunner = (args: string[], opts?: { configDir?: string | null }) => Promise<{ ok: boolean; stdout: string }>;

/**
 * Run `agy` subcommands (`usage`, `models`) with a thin wrapper HOME containing
 * only `.gemini -> configDir` when `configDir` is non-null, because those
 * subcommands have no `--gemini-dir` flag while `agy acp` does.
 */
export function runAgy(bin: string): AgyRunner {
  return (args, opts) =>
    new Promise((resolve) => {
      let wrapperHome: string | null = null;
      let env = process.env;
      if (opts?.configDir) {
        try {
          wrapperHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-agy-home-'));
          fs.symlinkSync(opts.configDir, path.join(wrapperHome, '.gemini'), 'dir');
          env = { ...process.env, HOME: wrapperHome };
        } catch {
          if (wrapperHome) fs.rmSync(wrapperHome, { recursive: true, force: true });
          wrapperHome = null;
        }
      }
      execFile(bin, args, { timeout: CLI_TIMEOUT_MS, cwd: os.homedir(), maxBuffer: 1 << 20, env }, (err, stdout) => {
        if (wrapperHome) fs.rmSync(wrapperHome, { recursive: true, force: true });
        resolve({ ok: !err, stdout: String(stdout ?? '') });
      });
    });
}

/**
 * Antigravity's state, read through agy itself and believed for a few
 * minutes. `agy usage` doubles as the sign-in check: it refuses ("Please sign
 * in") when there is no login. Tracks state per Gemini account (`configDir`).
 */
export class GeminiState {
  private readonly byAccount = new Map<string, GeminiStatus>();
  private readonly readingByAccount = new Map<string, Promise<GeminiStatus>>();
  private models: EngineModel[] | null = null;

  constructor(
    private readonly bin: () => string | null,
    private readonly run: (bin: string) => AgyRunner = runAgy,
    private readonly email: (configDir: string | null) => string | null = (configDir) => geminiAccountEmail(configDir),
    private readonly now: () => number = Date.now,
  ) {}

  /** What is known now for the default account (or `configDir`), without asking. */
  get cached(): GeminiStatus | null {
    return this.cachedFor(null);
  }

  cachedFor(configDir: string | null): GeminiStatus | null {
    return this.byAccount.get(accountKey(configDir)) ?? null;
  }

  /** Installed and signed in on any known (or default) account, as last read. */
  get available(): boolean {
    for (const st of this.byAccount.values()) {
      if (st.installed && st.signedIn) return true;
    }
    return false;
  }

  forget(configDir?: string | null): void {
    if (configDir === undefined) this.byAccount.clear();
    else this.byAccount.delete(accountKey(configDir));
  }

  read(force = false): Promise<GeminiStatus> {
    return this.readFor(null, force);
  }

  readFor(configDir: string | null, force = false): Promise<GeminiStatus> {
    const key = accountKey(configDir);
    const cached = this.byAccount.get(key);
    if (!force && cached && cached.at !== null && this.now() - cached.at < GEMINI_STATUS_TTL_MS) {
      return Promise.resolve(cached);
    }
    const inflight = this.readingByAccount.get(key);
    if (inflight) return inflight;
    const p = (async () => {
      const bin = this.bin();
      let status: GeminiStatus;
      if (!bin) status = { installed: false, signedIn: false, email: null, quotas: [], at: this.now() };
      else {
        const runner = this.run(bin);
        const { ok, stdout } = configDir ? await runner(['usage'], { configDir }) : await runner(['usage']);
        const quotas = ok ? parseUsage(stdout) : [];
        status = { installed: true, signedIn: ok, email: ok ? this.email(configDir) : null, quotas, at: this.now() };
      }
      this.byAccount.set(key, status);
      return status;
    })().finally(() => {
      this.readingByAccount.delete(key);
    });
    this.readingByAccount.set(key, p);
    return p;
  }

  /** The last model list read or heard from a session, without running `agy`. */
  get cachedModels(): EngineModel[] {
    return this.models ?? [];
  }

  /** Models a session listed: the freshest source there is. */
  rememberModels(models: EngineModel[]): boolean {
    if (!models.length) return false;
    const changed = JSON.stringify(models) !== JSON.stringify(this.models);
    this.models = models;
    return changed;
  }

  async listModels(configDir: string | null = null): Promise<EngineModel[]> {
    if (this.models) return this.models;
    const bin = this.bin();
    if (!bin) throw new Error('Antigravity (agy) is not installed on this server.');
    const runner = this.run(bin);
    const { ok, stdout } = configDir ? await runner(['models'], { configDir }) : await runner(['models']);
    if (!ok) throw new Error('Antigravity is not signed in. Sign in to Google first.');
    const models = parseModels(stdout);
    if (models.length) this.models = models;
    return models;
  }
}

/** Give agy this long to print its sign-in link. */
const URL_TIMEOUT_MS = 30_000;
/** After the code is sent, how long the exchange with Google may take. */
const EXCHANGE_TIMEOUT_MS = 60_000;
/** An abandoned sign-in holds a process; not for ever. */
const ABANDON_MS = 15 * 60_000;

/** The Google sign-in link agy prints. */
export function extractGoogleUrl(output: string): string | null {
  const m = /https:\/\/accounts\.google\.com\/[^\s"'\x1b]+/.exec(output);
  return m ? m[0] : null;
}

interface PendingLogin {
  name: string;
  configDir: string | null;
  child: ChildProcessWithoutNullStreams;
  output: string;
  exited: boolean;
  code: number | null;
  timer: NodeJS.Timeout;
}

/**
 * `agy acp --login`, driven over pipes (optionally isolated to `--gemini-dir`).
 *
 * No terminal needed: agy prints the link and reads the code (or the address
 * the browser landed on) from stdin whether or not stdin is a TTY -- checked
 * against agy 1.5.27, which answers a bad code with "couldn't log in" and a
 * good one with "Logged in as ...". Pipes are the least fragile choice: no
 * native module, no `script`, no Python, and nothing to strip but newlines.
 */
export class GeminiLogins {
  private readonly pending = new Map<string, PendingLogin>();

  constructor(
    private readonly bin: () => string | null,
    private readonly log: (message: string) => void,
    private readonly spawnLogin: (bin: string, configDir: string | null) => ChildProcessWithoutNullStreams = (bin, configDir) =>
      spawn(bin, ['acp', '--login', ...geminiDirArgs(configDir)], {
        cwd: os.homedir(),
        stdio: ['pipe', 'pipe', 'pipe'],
      }),
    private readonly dirs: { geminiDir: string; accountsDir: string } = {
      geminiDir: path.join(os.homedir(), '.gemini'),
      accountsDir: path.join(os.homedir(), '.gemini-accounts'),
    },
  ) {}

  start(name: string = DEFAULT_ACCOUNT_NAME): Promise<{ loginId: string; url: string }> {
    const bin = this.bin();
    if (!bin) return Promise.reject(new Error('Antigravity (agy) is not installed on this server.'));
    if (!/^[a-z0-9-]+$/.test(name)) {
      return Promise.reject(new Error('Account name may use lowercase letters, digits and hyphens only'));
    }
    const configDir = name === DEFAULT_ACCOUNT_NAME ? null : path.join(this.dirs.accountsDir, name);
    fs.mkdirSync(configDir ?? this.dirs.geminiDir, { recursive: true });
    if (configDir) shareGeminiConfig(this.dirs.geminiDir, this.dirs.accountsDir, this.log);
    const loginId = randomUUID();
    const child = this.spawnLogin(bin, configDir);
    const entry: PendingLogin = {
      name,
      configDir,
      child,
      output: '',
      exited: false,
      code: null,
      timer: setTimeout(() => this.cancel(loginId), ABANDON_MS),
    };
    entry.timer.unref();
    this.pending.set(loginId, entry);
    const onData = (chunk: Buffer): void => {
      entry.output = (entry.output + chunk.toString('utf8')).slice(-20_000);
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.stdin.on('error', () => undefined);
    child.on('exit', (code) => {
      entry.exited = true;
      entry.code = code;
    });
    child.on('error', () => {
      entry.exited = true;
    });
    this.log(`gemini login ${loginId} (${name}) started`);
    return new Promise((resolve, reject) => {
      const started = Date.now();
      const poll = setInterval(() => {
        const url = extractGoogleUrl(entry.output);
        if (url) {
          clearInterval(poll);
          resolve({ loginId, url });
        } else if (entry.exited || Date.now() - started > URL_TIMEOUT_MS) {
          clearInterval(poll);
          this.cancel(loginId);
          reject(new Error('Antigravity did not offer a sign-in link.'));
        }
      }, 100);
    });
  }

  /** Send the code; resolves with `{ name, configDir }` once agy says it is signed in, rejects when it refuses. */
  finish(loginId: string, code: string): Promise<{ name: string; configDir: string | null }> {
    const entry = this.pending.get(loginId);
    if (!entry) return Promise.reject(new Error('This sign-in has expired. Start again.'));
    const answer = code.replace(/\s+/g, '');
    if (!answer) return Promise.reject(new Error('Paste the code, or the address the browser landed on.'));
    const from = entry.output.length;
    entry.child.stdin.write(`${answer}\n`);
    return new Promise((resolve, reject) => {
      const started = Date.now();
      const poll = setInterval(() => {
        const said = entry.output.slice(Math.min(from, entry.output.length));
        if (/Logged in as/i.test(said) || (entry.exited && entry.code === 0)) {
          clearInterval(poll);
          this.done(loginId);
          if (entry.configDir) shareGeminiConfig(this.dirs.geminiDir, this.dirs.accountsDir, this.log);
          this.log(`gemini login ${loginId} (${entry.name}) signed in`);
          resolve({ name: entry.name, configDir: entry.configDir });
        } else if (/couldn't log in|login cancelled|error/i.test(said) || entry.exited || Date.now() - started > EXCHANGE_TIMEOUT_MS) {
          clearInterval(poll);
          this.cancel(loginId);
          this.log(`gemini login ${loginId} (${entry.name}) refused`);
          reject(new Error('Google refused that code. Start the sign-in again and paste the new code.'));
        }
      }, 100);
    });
  }

  cancel(loginId: string): void {
    const entry = this.pending.get(loginId);
    if (!entry) return;
    this.done(loginId);
    if (!entry.exited) {
      try {
        entry.child.kill('SIGTERM');
      } catch {
        // already gone
      }
    }
  }

  private done(loginId: string): void {
    const entry = this.pending.get(loginId);
    if (!entry) return;
    clearTimeout(entry.timer);
    this.pending.delete(loginId);
  }
}

/** Which Antigravity quota bucket a model draws from. */
export function geminiQuotaBucket(model?: string): 'claude' | 'gemini' {
  return model && isAntigravityClaudeModel(model) ? 'claude' : 'gemini';
}

/** Quotas in [quotas] belonging to [model]'s bucket. */
export function relevantGeminiQuotas(quotas: GeminiQuota[], model?: string): GeminiQuota[] {
  const match = geminiQuotaBucket(model) === 'claude' ? /claude/i : /gemini/i;
  return quotas.filter((q) => match.test(q.group));
}

/**
 * Whether an account's cached quotas show room (> 0% remaining, or a 0% limit
 * whose reset time has already passed) for [model]'s quota bucket. Unknown /
 * unread quotas are treated as having room until proven otherwise.
 */
export function geminiAccountHasRoom(
  quotas: GeminiQuota[] | null | undefined,
  now: number,
  model?: string,
): boolean {
  if (!quotas || quotas.length === 0) return true;
  const rel = relevantGeminiQuotas(quotas, model);
  if (rel.length === 0) return true;
  return !rel.some((q) => q.remaining <= 0 && (q.resetsAt === null || q.resetsAt > now));
}

/**
 * When Antigravity's used-up quota comes back: the latest reset among the
 * quotas for this model's bucket at 0% left (Claude models on Antigravity use
 * Google's "Claude and GPT models" bucket; everything else uses "Gemini Models"),
 * or null when none is at 0 or the report gives no time.
 */
export function geminiQuotaBack(quotas: GeminiQuota[], now: number, model?: string): number | null {
  const spent = relevantGeminiQuotas(quotas, model).filter(
    (q) => q.remaining <= 0 && q.resetsAt !== null && q.resetsAt > now,
  );
  return spent.length ? Math.max(...spent.map((q) => q.resetsAt as number)) : null;
}
