// Multi-account support for Google Antigravity (`agy`).
//
// The default account lives in `~/.gemini` (`configDir: null`, `agy acp` with no
// `--gemini-dir`); named accounts live under `~/.gemini-accounts/<name>/` and
// run via `agy acp --gemini-dir <dir>` (which isolates both `.gemini` and
// `<dir>/antigravity-cli`). User customizations (`config/` with MCPs, rules,
// skills) and shared Antigravity CLI state (`antigravity-cli/{bin,builtin,...}`)
// are symlinked from the default account while credentials (`google_accounts.json`,
// `antigravity-cli/antigravity-oauth-token`, `antigravity-cli/cache`, etc.) stay
// strictly isolated per account.
import { look } from './oneLook.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { GeminiAccountInfo, GeminiQuota } from '@claude-persist/shared';
import { DEFAULT_ACCOUNT_NAME, defaultTwin, linkSharedEntry, samePath } from './accounts.js';
import { ChatAccounts } from './chatAccounts.js';
import { geminiAccountHasRoom, geminiQuotaBack, geminiQuotaBucket } from './gemini.js';
import { accountKey, type IdentityOf, type RotationState } from './rotation.js';

/** Antigravity-CLI subdirectories safe and desirable to share across Google accounts. */
const SHARED_ANTIGRAVITY_SUBDIRS = ['bin', 'builtin', 'conversations', 'brain', 'annotations', 'implicit'];

/** Whether `dir` holds Antigravity OAuth credentials on disk. */
export function hasGeminiCredentials(dir: string): boolean {
  return fs.existsSync(path.join(dir, 'antigravity-cli', 'antigravity-oauth-token'));
}

/** Whether this Gemini account can actually be used. */
export function geminiAccountSignedIn(configDir: string | null, geminiDir: string): boolean {
  return hasGeminiCredentials(configDir ?? geminiDir);
}

/**
 * The Google email signed into `dir` (default `~/.gemini` when `configDir` is null).
 * Checks `google_accounts.json` first, then `antigravity-oauth-token`'s `id_token_email`.
 */
export function geminiAccountEmail(configDir: string | null, geminiDir = path.join(os.homedir(), '.gemini')): string | null {
  const dir = configDir ?? geminiDir;
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(dir, 'google_accounts.json'), 'utf8')) as { active?: unknown };
    if (typeof raw.active === 'string' && raw.active) return raw.active;
  } catch {
    // not written yet — try the oauth token file
  }
  try {
    const tok = JSON.parse(fs.readFileSync(path.join(dir, 'antigravity-cli', 'antigravity-oauth-token'), 'utf8')) as {
      id_token_email?: unknown;
    };
    if (typeof tok.id_token_email === 'string' && tok.id_token_email) return tok.id_token_email;
  } catch {
    // unreadable or absent
  }
  return null;
}

/**
 * Which Google account a Gemini dir actually logs into (lowercased email).
 *
 * Two directories logged into the same Google account share one Google quota,
 * so rotation treats them as one account and `scanGeminiAccounts` collapses a
 * default twin into the named copy.
 */
export function geminiAccountIdentity(configDir: string | null, geminiDir = path.join(os.homedir(), '.gemini')): string | null {
  const email = geminiAccountEmail(configDir, geminiDir);
  return email ? email.toLowerCase() : null;
}

/**
 * Discover known Gemini accounts. Always includes `default` (`configDir: null`)
 * unless a named account already holds the same Google login (`defaultTwin`).
 * Named directories under `accountsDir` appear once they hold OAuth credentials.
 */
export function scanGeminiAccounts(
  geminiDir: string,
  accountsDir: string,
  identity?: (configDir: string | null) => string | null,
): Array<{ name: string; configDir: string | null }> {
  const out: Array<{ name: string; configDir: string | null }> = [{ name: DEFAULT_ACCOUNT_NAME, configDir: null }];
  let entries: string[] = [];
  try {
    entries = fs.readdirSync(accountsDir);
  } catch {
    entries = [];
  }
  const named: string[] = [];
  for (const name of entries.sort()) {
    const dir = path.join(accountsDir, name);
    if (hasGeminiCredentials(dir)) {
      out.push({ name, configDir: dir });
      named.push(dir);
    }
  }
  if (identity && defaultTwin(named, identity)) out.shift();
  return out;
}

/**
 * Share `~/.gemini/config/` (MCPs, rules, skills) and non-credential
 * `antigravity-cli` state into every named Gemini account via symlink.
 * Credential and per-process state (`google_accounts.json`, `antigravity-oauth-token`,
 * `cache/`, `jetski_state.pbtxt`, `conversation_summaries.db`, logs) remain isolated.
 */
export function shareGeminiConfig(
  geminiDir: string,
  accountsDir: string,
  log: (message: string) => void = () => undefined,
): void {
  let entries: string[];
  try {
    entries = fs.readdirSync(accountsDir);
  } catch {
    return;
  }
  for (const name of entries) {
    const dir = path.join(accountsDir, name);
    try {
      if (!fs.statSync(dir).isDirectory()) continue;
    } catch {
      continue;
    }
    linkSharedEntry(
      path.join(geminiDir, 'config'),
      path.join(dir, 'config'),
      `gemini account ${name}: linked config to the default account's`,
      `gemini account ${name}: copied config from the default account (symlinks unavailable)`,
      log,
    );
    for (const sub of SHARED_ANTIGRAVITY_SUBDIRS) {
      linkSharedEntry(
        path.join(geminiDir, 'antigravity-cli', sub),
        path.join(dir, 'antigravity-cli', sub),
        `gemini account ${name}: linked antigravity-cli/${sub} to the default account's`,
        `gemini account ${name}: copied antigravity-cli/${sub} from the default account (symlinks unavailable)`,
        log,
      );
    }
  }
}

export interface GeminiAccountsStoreOptions {
  /** Defaults to ~/.gemini. */
  geminiDir?: string;
  /** Defaults to ~/.gemini-accounts. */
  accountsDir?: string;
  /** Defaults to ~/.claude-persist; the active choice persists as gemini-account.json inside it. */
  stateDir?: string;
}

/** Persists which Gemini account is the active default across daemon restarts. */
export class GeminiAccountsStore {
  private readonly geminiDir: string;
  private readonly accountsDir: string;
  private readonly stateFile: string;
  private activeConfigDir: string | null = null;

  constructor(opts: GeminiAccountsStoreOptions = {}) {
    this.geminiDir = opts.geminiDir ?? path.join(os.homedir(), '.gemini');
    this.accountsDir = opts.accountsDir ?? path.join(os.homedir(), '.gemini-accounts');
    this.stateFile = path.join(opts.stateDir ?? path.join(os.homedir(), '.claude-persist'), 'gemini-account.json');
    this.load();
  }

  private load(): void {
    try {
      const raw = JSON.parse(fs.readFileSync(this.stateFile, 'utf8')) as { configDir?: string | null };
      this.activeConfigDir = raw.configDir ?? null;
    } catch {
      this.activeConfigDir = null;
    }
  }

  private persist(): void {
    fs.mkdirSync(path.dirname(this.stateFile), { recursive: true });
    fs.writeFileSync(this.stateFile, JSON.stringify({ configDir: this.activeConfigDir }));
  }

  get dirs(): { geminiDir: string; accountsDir: string } {
    return { geminiDir: this.geminiDir, accountsDir: this.accountsDir };
  }

  /** Where a named or default Gemini account keeps its files. */
  dirForName(name: string): string {
    return name === DEFAULT_ACCOUNT_NAME ? this.geminiDir : path.join(this.accountsDir, name);
  }

  readonly identity = (configDir: string | null): string | null =>
    geminiAccountIdentity(configDir, this.geminiDir);

  private namedDirs(): string[] {
    return scanGeminiAccounts(this.geminiDir, this.accountsDir)
      .map((a) => a.configDir)
      .filter((d): d is string => d !== null && !samePath(d, this.geminiDir));
  }

  private effectiveActive(): string | null {
    const named = this.namedDirs();
    // A chosen account whose folder was deleted (or lost its login file) is no
    // account to start chats on: `agy acp --gemini-dir` would just answer
    // "Authentication required". Fall back to the default as if never chosen.
    if (this.activeConfigDir !== null && named.some((d) => samePath(d, this.activeConfigDir as string))) {
      return this.activeConfigDir;
    }
    return defaultTwin(named, this.identity);
  }

  /** null = default account (`~/.gemini`, no `--gemini-dir` override). */
  get active(): string | null {
    return look(this, 'active', () => this.effectiveActive());
  }

  activeConcreteDir(): string {
    return this.effectiveActive() ?? this.geminiDir;
  }

  allConcreteDirs(): string[] {
    return this.list().map((a) => a.configDir ?? this.geminiDir);
  }

  list(): GeminiAccountInfo[] {
    return look(this, 'list', () => this.read());
  }

  private read(): GeminiAccountInfo[] {
    const active = this.effectiveActive();
    return scanGeminiAccounts(this.geminiDir, this.accountsDir, this.identity).map((a) => {
      const email = geminiAccountEmail(a.configDir, this.geminiDir);
      return {
        ...a,
        active: a.configDir === active,
        signedIn: geminiAccountSignedIn(a.configDir, this.geminiDir),
        ...(email ? { email } : {}),
        lastUsage: null,
      };
    });
  }

  get activeName(): string | null {
    return this.list().find((a) => a.active)?.name ?? null;
  }

  setActive(configDir: string | null): GeminiAccountInfo[] {
    this.activeConfigDir = configDir;
    this.persist();
    return this.list();
  }
}

export interface GeminiRotationDeps {
  accounts(): GeminiAccountInfo[];
  defaultAccount(): string | null;
  ownAccount(sessionId: string): string | null | undefined;
  setOwnAccount(sessionId: string, configDir: string | null, name: string, reason: string): void;
  identityOf: IdentityOf<GeminiAccountInfo>;
  switchOnLimit(): boolean;
  settleMs: number;
  now?(): number;
}

/**
 * Quota-aware Gemini account rotation across both Antigravity buckets
 * (`gemini` for Gemini/Orchestrator models, `claude` for Claude-via-Google).
 * Uses cached per-account `lastUsage.quotas` so exhausted accounts are skipped
 * immediately and all-limited waits use the earliest reset across accounts.
 */
export class GeminiRotation {
  readonly unusable = new Set<string>();
  private readonly states: Record<'gemini' | 'claude', RotationState>;
  private readonly limitedAt: Record<'gemini' | 'claude', Map<string, number>> = {
    gemini: new Map(),
    claude: new Map(),
  };
  private readonly chats: Record<'gemini' | 'claude', ChatAccounts<GeminiAccountInfo>>;

  constructor(private readonly deps: GeminiRotationDeps) {
    this.states = {
      gemini: { limited: new Map(), unusable: this.unusable, lastSwitchAt: 0 },
      claude: { limited: new Map(), unusable: this.unusable, lastSwitchAt: 0 },
    };
    const makeChat = (state: RotationState) =>
      new ChatAccounts<GeminiAccountInfo>({
        accounts: deps.accounts,
        defaultAccount: deps.defaultAccount,
        ownAccount: deps.ownAccount,
        setOwnAccount: deps.setOwnAccount,
        rotation: state,
        identityOf: deps.identityOf,
        switchOnLimit: deps.switchOnLimit,
        settleMs: deps.settleMs,
        now: deps.now,
      });
    this.chats = {
      gemini: makeChat(this.states.gemini),
      claude: makeChat(this.states.claude),
    };
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  of(sessionId: string): string | null {
    return this.chats.gemini.of(sessionId);
  }

  move(sessionId: string, configDir: string | null, reason: string): string {
    return this.chats.gemini.move(sessionId, configDir, reason);
  }

  noteGlobalSwitch(): void {
    const t = this.now();
    this.states.gemini.lastSwitchAt = t;
    this.states.claude.lastSwitchAt = t;
  }

  clearAccountFailure(identity: string): void {
    this.unusable.delete(identity);
    this.states.gemini.limited.delete(identity);
    this.states.claude.limited.delete(identity);
  }

  /** Clear a limit mark once a fresher `agy usage` reading confirms the bucket has room again. */
  noteFreshUsage(identity: string, quotas: GeminiQuota[], readingAt: number): void {
    const now = this.now();
    for (const bucket of ['gemini', 'claude'] as const) {
      const modelHint = bucket === 'claude' ? 'claude-opus' : undefined;
      const markedAt = this.limitedAt[bucket].get(identity) ?? 0;
      if (readingAt > markedAt && geminiAccountHasRoom(quotas, now, modelHint)) {
        this.states[bucket].limited.delete(identity);
        this.limitedAt[bucket].delete(identity);
      }
    }
  }

  /** Sync every signed-in account's cached 0%-remaining quotas into the bucket's limited map. */
  private syncExhaustedFromQuotas(bucket: 'gemini' | 'claude', excludeConfigDir: string | null, now: number): void {
    const modelHint = bucket === 'claude' ? 'claude-opus' : undefined;
    const state = this.states[bucket];
    for (const acc of this.deps.accounts()) {
      if (!acc.signedIn) continue;
      if (accountKey(acc.configDir) === accountKey(excludeConfigDir)) continue;
      const quotas = acc.lastUsage?.quotas;
      if (!quotas || quotas.length === 0) continue;
      if (!geminiAccountHasRoom(quotas, now, modelHint)) {
        const resetAt = geminiQuotaBack(quotas, now, modelHint) ?? now + 15 * 60_000;
        const id = this.deps.identityOf(acc);
        const prev = state.limited.get(id) ?? 0;
        if (resetAt > prev) {
          state.limited.set(id, resetAt);
          this.limitedAt[bucket].set(id, acc.lastUsage?.at ?? now);
        }
      }
    }
  }

  limited(sessionId: string, ownResetAt: number, model?: string): { retryAt: number; switchedTo: string | null; why: string } {
    const bucket = geminiQuotaBucket(model);
    const now = this.now();
    const current = this.of(sessionId);
    const currentAccount = this.deps.accounts().find((a) => accountKey(a.configDir) === accountKey(current));
    const currentId = currentAccount ? this.deps.identityOf(currentAccount) : accountKey(current);
    this.limitedAt[bucket].set(currentId, now);
    this.syncExhaustedFromQuotas(bucket, current, now);
    return this.chats[bucket].limited(sessionId, ownResetAt);
  }

  /** The chat's Google login stopped working; move it to a signed-in account with room in its model's bucket. */
  loginFailed(sessionId: string, model?: string): { retryAt: number; switchedTo: string | null } {
    const bucket = geminiQuotaBucket(model);
    this.syncExhaustedFromQuotas(bucket, this.of(sessionId), this.now());
    return this.chats[bucket].loginFailed(sessionId);
  }

  beforeRetry(sessionId: string, model?: string): string | null {
    const bucket = geminiQuotaBucket(model);
    const now = this.now();
    this.syncExhaustedFromQuotas(bucket, null, now);
    return this.chats[bucket].beforeRetry(sessionId);
  }
}
