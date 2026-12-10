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
import type { EngineModel, GeminiQuota, GeminiStatus } from '@claude-persist/shared';
import type { AcpCommand } from './acp.js';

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

/** `agy acp`, ready to spawn; null when agy is not installed. */
export function agyAcpCommand(): AcpCommand | null {
  const bin = agyBinary();
  return bin ? { cmd: bin, args: ['acp'] } : null;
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

/** The lines of `agy models`: id, tab, name. */
export function parseModels(text: string): EngineModel[] {
  const out: EngineModel[] = [];
  for (const line of text.split('\n')) {
    const cols = line.replace(/\r$/, '').split('\t');
    if (cols.length < 2 || !cols[0].trim() || /\s/.test(cols[0].trim())) continue;
    out.push({ value: cols[0].trim(), displayName: cols[1].trim() || cols[0].trim() });
  }
  return out;
}

/** The signed-in Google account, from the file Antigravity keeps it in. */
export function geminiEmail(home = os.homedir()): string | null {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(home, '.gemini', 'google_accounts.json'), 'utf8')) as { active?: unknown };
    return typeof raw.active === 'string' && raw.active ? raw.active : null;
  } catch {
    return null;
  }
}

/** Run agy with these arguments; its output and whether it succeeded. */
export type AgyRunner = (args: string[]) => Promise<{ ok: boolean; stdout: string }>;

export function runAgy(bin: string): AgyRunner {
  return (args) =>
    new Promise((resolve) => {
      execFile(bin, args, { timeout: CLI_TIMEOUT_MS, cwd: os.homedir(), maxBuffer: 1 << 20 }, (err, stdout) => {
        resolve({ ok: !err, stdout: String(stdout ?? '') });
      });
    });
}

/**
 * Antigravity's state, read through agy itself and believed for a few
 * minutes. `agy usage` doubles as the sign-in check: it refuses ("Please sign
 * in") when there is no login.
 */
export class GeminiState {
  private status: GeminiStatus | null = null;
  private reading: Promise<GeminiStatus> | null = null;
  private models: EngineModel[] | null = null;

  constructor(
    private readonly bin: () => string | null,
    private readonly run: (bin: string) => AgyRunner = runAgy,
    private readonly email: () => string | null = () => geminiEmail(),
    private readonly now: () => number = Date.now,
  ) {}

  /** What is known now, without asking: for decisions that cannot wait. */
  get cached(): GeminiStatus | null {
    return this.status;
  }

  /** Installed and signed in, as last read. */
  get available(): boolean {
    return !!this.status?.installed && this.status.signedIn;
  }

  forget(): void {
    this.status = null;
  }

  read(force = false): Promise<GeminiStatus> {
    if (!force && this.status && this.status.at !== null && this.now() - this.status.at < GEMINI_STATUS_TTL_MS) {
      return Promise.resolve(this.status);
    }
    if (this.reading) return this.reading;
    this.reading = (async () => {
      const bin = this.bin();
      let status: GeminiStatus;
      if (!bin) status = { installed: false, signedIn: false, email: null, quotas: [], at: this.now() };
      else {
        const { ok, stdout } = await this.run(bin)(['usage']);
        const quotas = ok ? parseUsage(stdout) : [];
        status = { installed: true, signedIn: ok, email: ok ? this.email() : null, quotas, at: this.now() };
      }
      this.status = status;
      return status;
    })().finally(() => {
      this.reading = null;
    });
    return this.reading;
  }

  /** Models a session listed: the freshest source there is. */
  rememberModels(models: EngineModel[]): boolean {
    if (!models.length) return false;
    const changed = JSON.stringify(models) !== JSON.stringify(this.models);
    this.models = models;
    return changed;
  }

  async listModels(): Promise<EngineModel[]> {
    if (this.models) return this.models;
    const bin = this.bin();
    if (!bin) throw new Error('Antigravity (agy) is not installed on this server.');
    const { ok, stdout } = await this.run(bin)(['models']);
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
  child: ChildProcessWithoutNullStreams;
  output: string;
  exited: boolean;
  code: number | null;
  timer: NodeJS.Timeout;
}

/**
 * `agy acp --login`, driven over pipes.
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
    private readonly spawnLogin: (bin: string) => ChildProcessWithoutNullStreams = (bin) =>
      spawn(bin, ['acp', '--login'], { cwd: os.homedir(), stdio: ['pipe', 'pipe', 'pipe'] }),
  ) {}

  start(): Promise<{ loginId: string; url: string }> {
    const bin = this.bin();
    if (!bin) return Promise.reject(new Error('Antigravity (agy) is not installed on this server.'));
    const loginId = randomUUID();
    const child = this.spawnLogin(bin);
    const entry: PendingLogin = {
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
    this.log(`gemini login ${loginId} started`);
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

  /** Send the code; resolves once agy says it is signed in, rejects when it refuses. */
  finish(loginId: string, code: string): Promise<void> {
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
          this.log(`gemini login ${loginId} signed in`);
          resolve();
        } else if (/couldn't log in|login cancelled|error/i.test(said) || entry.exited || Date.now() - started > EXCHANGE_TIMEOUT_MS) {
          clearInterval(poll);
          this.cancel(loginId);
          this.log(`gemini login ${loginId} refused`);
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

/**
 * When Gemini's used-up quota comes back: the latest reset among its Gemini
 * quotas at 0% left (all of them must be back before a turn can run), or null
 * when none is at 0 or the report gives no time.
 */
export function geminiQuotaBack(quotas: GeminiQuota[], now: number): number | null {
  const spent = quotas.filter((q) => /gemini/i.test(q.group) && q.remaining <= 0 && q.resetsAt !== null && q.resetsAt > now);
  return spent.length ? Math.max(...spent.map((q) => q.resetsAt as number)) : null;
}
