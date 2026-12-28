// Several Codex accounts, the one in use, and moving chats between them.
//
// An account is a CODEX_HOME: the default is ~/.codex (`configDir: null`),
// named ones live under ~/.codex-accounts/<name>. Codex keeps the ChatGPT login
// in <home>/auth.json, so a folder holding one is an account.
//
// Rotation, reserve and per-chat accounts work as they do for Claude and Gemini
// (rotation.ts, chatAccounts.ts, reserve.ts): one quota per ChatGPT login, kept
// by its 5-hour and weekly windows.
import { look } from './oneLook.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { CodexAccountInfo, CodexLimit } from '@claude-persist/shared';
import { DEFAULT_ACCOUNT_NAME, defaultTwin, samePath } from './accounts.js';
import { ChatAccounts } from './chatAccounts.js';
import { accountKey, nextUsableAccount, type IdentityOf, type RotationState } from './rotation.js';

/** Whether this CODEX_HOME holds a ChatGPT login on disk. */
export function hasCodexCredentials(dir: string): boolean {
  return fs.existsSync(path.join(dir, 'auth.json'));
}

/** Who auth.json says is signed in. Reads claims only; never the tokens themselves. */
export function codexAuthClaims(dir: string): { email: string | null; accountId: string | null; plan: string | null } {
  const none = { email: null, accountId: null, plan: null };
  let raw: { tokens?: { id_token?: unknown; account_id?: unknown } | null };
  try {
    raw = JSON.parse(fs.readFileSync(path.join(dir, 'auth.json'), 'utf8'));
  } catch {
    return none;
  }
  const tokens = raw?.tokens;
  let accountId = typeof tokens?.account_id === 'string' && tokens.account_id ? tokens.account_id : null;
  let email: string | null = null;
  let plan: string | null = null;
  // The id_token is a JWT; its middle part says who it is for.
  const idToken = typeof tokens?.id_token === 'string' ? tokens.id_token : null;
  const part = idToken?.split('.')[1];
  if (part) {
    try {
      const claims = JSON.parse(Buffer.from(part, 'base64url').toString('utf8')) as {
        email?: unknown;
        'https://api.openai.com/auth'?: { chatgpt_account_id?: unknown; chatgpt_plan_type?: unknown };
      };
      if (typeof claims.email === 'string' && claims.email) email = claims.email;
      const auth = claims['https://api.openai.com/auth'];
      if (!accountId && typeof auth?.chatgpt_account_id === 'string' && auth.chatgpt_account_id) accountId = auth.chatgpt_account_id;
      if (typeof auth?.chatgpt_plan_type === 'string' && auth.chatgpt_plan_type) plan = auth.chatgpt_plan_type;
    } catch {
      // not a JWT we can read
    }
  }
  return { email, accountId, plan };
}

/** What the last app-server reading said about an account, when there was one. */
export type CodexKnown = (configDir: string | null) => { signedIn: boolean; email?: string | null; plan?: string | null } | null;

/**
 * Which ChatGPT login a CODEX_HOME uses: the email, and the workspace when
 * auth.json names it (one person in two workspaces has two quotas). Two
 * folders signed into the same login share one quota, so rotation counts them
 * as one account.
 */
export function codexAccountIdentity(dir: string, known?: { email?: string | null } | null): string | null {
  const claims = codexAuthClaims(dir);
  const email = (claims.email ?? known?.email ?? null)?.toLowerCase() ?? null;
  if (!email) return claims.accountId;
  return claims.accountId ? `${email}#${claims.accountId}` : email;
}

/**
 * Known Codex accounts. Always the default (`configDir: null`), unless a named
 * account holds the same login (`defaultTwin`); named folders under
 * `accountsDir` appear once they hold a login (auth.json, or a reading that
 * said signed in).
 */
export function scanCodexAccounts(
  accountsDir: string,
  identity?: (configDir: string | null) => string | null,
  known?: CodexKnown,
): Array<{ name: string; configDir: string | null }> {
  const out: Array<{ name: string; configDir: string | null }> = [{ name: DEFAULT_ACCOUNT_NAME, configDir: null }];
  const named: string[] = [];
  for (const dir of codexAccountDirs(accountsDir)) {
    if (hasCodexCredentials(dir) || known?.(dir)?.signedIn) {
      out.push({ name: path.basename(dir), configDir: dir });
      named.push(dir);
    }
  }
  if (identity && defaultTwin(named, identity)) out.shift();
  return out;
}

/** Every folder under ~/.codex-accounts, signed in or not (one may be mid sign-in). */
export function codexAccountDirs(accountsDir: string): string[] {
  let entries: string[] = [];
  try {
    entries = fs.readdirSync(accountsDir).sort();
  } catch {
    return [];
  }
  return entries
    .filter((name) => /^[a-z0-9-]+$/.test(name))
    .map((name) => path.join(accountsDir, name))
    .filter((dir) => {
      try {
        return fs.statSync(dir).isDirectory();
      } catch {
        return false;
      }
    });
}

export interface CodexAccountsStoreOptions {
  /** Defaults to ~/.codex. */
  codexDir?: string;
  /** Defaults to ~/.codex-accounts. */
  accountsDir?: string;
  /** Defaults to ~/.claude-persist; the active choice persists as codex-account.json inside it. */
  stateDir?: string;
  /** The last reading of each account, to know logins Codex keeps outside auth.json. */
  known?: CodexKnown;
}

/** Which Codex account new chats use, kept across daemon restarts. */
export class CodexAccountsStore {
  private readonly codexDir: string;
  private readonly accountsDir: string;
  private readonly stateFile: string;
  private readonly known: CodexKnown;
  private activeConfigDir: string | null = null;

  constructor(opts: CodexAccountsStoreOptions = {}) {
    this.codexDir = opts.codexDir ?? path.join(os.homedir(), '.codex');
    this.accountsDir = opts.accountsDir ?? path.join(os.homedir(), '.codex-accounts');
    this.stateFile = path.join(opts.stateDir ?? path.join(os.homedir(), '.claude-persist'), 'codex-account.json');
    this.known = opts.known ?? (() => null);
    try {
      const raw = JSON.parse(fs.readFileSync(this.stateFile, 'utf8')) as { configDir?: string | null };
      this.activeConfigDir = raw.configDir ?? null;
    } catch {
      this.activeConfigDir = null;
    }
  }

  get dirs(): { codexDir: string; accountsDir: string } {
    return { codexDir: this.codexDir, accountsDir: this.accountsDir };
  }

  /** The CODEX_HOME an account runs with. */
  homeOf(configDir: string | null): string {
    return configDir ?? this.codexDir;
  }

  readonly identity = (configDir: string | null): string | null =>
    codexAccountIdentity(this.homeOf(configDir), this.known(configDir));

  readonly identityOf: IdentityOf<CodexAccountInfo> = (account) => this.identity(account.configDir) ?? accountKey(account.configDir);

  signedIn(configDir: string | null): boolean {
    const known = this.known(configDir);
    if (known) return known.signedIn;
    return hasCodexCredentials(this.homeOf(configDir));
  }

  private namedDirs(): string[] {
    return scanCodexAccounts(this.accountsDir, undefined, this.known)
      .map((a) => a.configDir)
      .filter((d): d is string => d !== null && !samePath(d, this.codexDir));
  }

  private effectiveActive(): string | null {
    const named = this.namedDirs();
    // A chosen account whose folder is gone (or lost its login) is not one to start chats on.
    if (this.activeConfigDir !== null && named.some((d) => samePath(d, this.activeConfigDir as string))) return this.activeConfigDir;
    return defaultTwin(named, this.identity);
  }

  /** null = the default account (~/.codex). */
  get active(): string | null {
    return look(this, 'active', () => this.effectiveActive());
  }

  list(): CodexAccountInfo[] {
    return look(this, 'list', () => this.read());
  }

  private read(): CodexAccountInfo[] {
    const active = this.effectiveActive();
    return scanCodexAccounts(this.accountsDir, this.identity, this.known).map((a) => {
      const home = this.homeOf(a.configDir);
      const claims = codexAuthClaims(home);
      const known = this.known(a.configDir);
      const email = claims.email ?? known?.email ?? null;
      const plan = known?.plan ?? claims.plan;
      return {
        ...a,
        active: a.configDir === active,
        signedIn: this.signedIn(a.configDir),
        ...(email ? { email } : {}),
        ...(plan ? { plan } : {}),
        lastUsage: null,
      };
    });
  }

  setActive(configDir: string | null): CodexAccountInfo[] {
    this.activeConfigDir = configDir;
    fs.mkdirSync(path.dirname(this.stateFile), { recursive: true });
    fs.writeFileSync(this.stateFile, JSON.stringify({ configDir }));
    return this.list();
  }
}

// ---------- limits and reserve ----------------------------------------------

/**
 * When an account may be used again, or null while it has room: once any
 * window reaches `line` percent used (100 without a reserve), the latest
 * reset among those windows. A reading from before a window reset says
 * nothing about now; a spent window with no reset time waits `fallbackMs`.
 */
export function codexSpentUntil(
  limits: CodexLimit[] | null | undefined,
  now: number,
  reserve = 0,
  fallbackMs = 15 * 60_000,
): number | null {
  if (!limits || limits.length === 0) return null;
  const line = 100 - Math.max(0, reserve);
  let until: number | null = null;
  for (const l of limits) {
    if (typeof l.usedPercent !== 'number' || l.usedPercent < line) continue;
    if (l.resetsAt !== null && l.resetsAt <= now) continue;
    const back = l.resetsAt ?? now + fallbackMs;
    until = until === null ? back : Math.max(until, back);
  }
  return until;
}

/** When a used-up Codex limit comes back (epoch ms); null when none is at 100% or Codex gives no time. */
export function codexLimitBack(limits: CodexLimit[] | null | undefined, now: number): number | null {
  const spent = (limits ?? []).filter((l) => l.usedPercent >= 100 && l.resetsAt !== null && l.resetsAt > now);
  return spent.length ? Math.max(...spent.map((l) => l.resetsAt as number)) : null;
}

export interface CodexRotationDeps {
  /** Every account, with `lastUsage` and `reservePercent` attached. */
  accounts(): CodexAccountInfo[];
  defaultAccount(): string | null;
  ownAccount(sessionId: string): string | null | undefined;
  setOwnAccount(sessionId: string, configDir: string | null, name: string, reason: string): void;
  /** Move the default (and the chats following it) to another account. */
  setDefault(configDir: string | null, name: string, reason: string): void;
  /** The chats with this account as their own. */
  chatsOwning(configDir: string | null): string[];
  identityOf: IdentityOf<CodexAccountInfo>;
  switchOnLimit(): boolean;
  settleMs: number;
  log?(message: string): void;
  now?(): number;
}

/**
 * Codex account rotation: one quota per ChatGPT login, read from each
 * account's cached limits so a spent account is skipped before a turn is
 * refused there, and a reserve keeps part of each plan unused.
 */
export class CodexRotation {
  readonly state: RotationState = { limited: new Map(), unusable: new Set(), lastSwitchAt: 0 };
  /** When each limit mark was set, so only a fresher reading lifts it. */
  private readonly limitedAt = new Map<string, number>();
  /** The marks a reserve set rather than a refusal, so lowering the reserve lifts them. */
  readonly reserveMarks = new Map<string, number>();
  private readonly chats: ChatAccounts<CodexAccountInfo>;

  constructor(private readonly deps: CodexRotationDeps) {
    this.chats = new ChatAccounts<CodexAccountInfo>({
      accounts: deps.accounts,
      defaultAccount: deps.defaultAccount,
      ownAccount: deps.ownAccount,
      setOwnAccount: deps.setOwnAccount,
      rotation: this.state,
      identityOf: deps.identityOf,
      switchOnLimit: deps.switchOnLimit,
      settleMs: deps.settleMs,
      now: deps.now,
    });
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private find(configDir: string | null): CodexAccountInfo | undefined {
    return this.deps.accounts().find((a) => accountKey(a.configDir) === accountKey(configDir));
  }

  private idOf(configDir: string | null): string {
    const a = this.find(configDir);
    return a ? this.deps.identityOf(a) : accountKey(configDir);
  }

  of(sessionId: string): string | null {
    return this.chats.of(sessionId);
  }

  move(sessionId: string, configDir: string | null, reason: string): string {
    return this.chats.move(sessionId, configDir, reason);
  }

  noteGlobalSwitch(): void {
    this.state.lastSwitchAt = this.now();
  }

  /** Signed in again: whatever was wrong with its login is fixed. */
  clearAccountFailure(identity: string): void {
    this.state.unusable.delete(identity);
    this.state.limited.delete(identity);
    this.limitedAt.delete(identity);
    this.reserveMarks.delete(identity);
  }

  /** A fresher reading shows room (within its reserve): lift the mark. */
  noteFreshUsage(identity: string, limits: CodexLimit[], readingAt: number, reserve = 0): void {
    const markedAt = this.limitedAt.get(identity) ?? 0;
    if (readingAt > markedAt && codexSpentUntil(limits, this.now(), reserve) === null) {
      this.state.limited.delete(identity);
      this.limitedAt.delete(identity);
      this.reserveMarks.delete(identity);
    }
  }

  /** Mark every signed-in account whose cached limits are used up (or past its reserve) as limited until they reset. */
  private syncFromLimits(exclude: string | null | undefined, now: number): void {
    for (const acc of this.deps.accounts()) {
      if (!acc.signedIn) continue;
      if (exclude !== undefined && accountKey(acc.configDir) === accountKey(exclude)) continue;
      const limits = acc.lastUsage?.limits;
      if (!limits?.length) continue;
      const reserve = acc.reservePercent ?? 0;
      const until = codexSpentUntil(limits, now, reserve);
      if (until === null) continue;
      const id = this.deps.identityOf(acc);
      if ((this.state.limited.get(id) ?? 0) < until) {
        this.state.limited.set(id, until);
        this.limitedAt.set(id, acc.lastUsage?.at ?? now);
        if (codexSpentUntil(limits, now, 0) === null) this.reserveMarks.set(id, until);
      }
    }
  }

  /** The chat's account refused a turn for its limit: move it, or say when to retry. */
  limited(sessionId: string, ownResetAt: number): { retryAt: number; switchedTo: string | null; why: string } {
    const now = this.now();
    const current = this.of(sessionId);
    const id = this.idOf(current);
    this.limitedAt.set(id, now);
    this.reserveMarks.delete(id);
    this.syncFromLimits(current, now);
    return this.chats.limited(sessionId, ownResetAt);
  }

  /** The chat's ChatGPT login stopped working: move it to one that works, if any. */
  loginFailed(sessionId: string): { retryAt: number; switchedTo: string | null } {
    this.syncFromLimits(this.of(sessionId), this.now());
    return this.chats.loginFailed(sessionId);
  }

  /** A queued retry is due: put the chat on an account with room, if its own has none. */
  beforeRetry(sessionId: string): string | null {
    this.syncFromLimits(undefined, this.now());
    return this.chats.beforeRetry(sessionId);
  }

  /**
   * An account's usage was read: if it has reached its reserve, keep it aside
   * until the window resets and move what runs on it to an account with room.
   * With nowhere to go, chats stay: better a turn on a reserve than none.
   * Lowering the reserve lifts the mark it set, never a real refusal.
   */
  keepReserve(configDir: string | null): { until: number | null; movedTo: string | null } {
    const account = this.find(configDir);
    if (!account) return { until: null, movedTo: null };
    const id = this.deps.identityOf(account);
    const now = this.now();
    const reserve = account.reservePercent ?? 0;
    const limits = account.lastUsage?.limits;
    const until = reserve > 0 ? codexSpentUntil(limits, now, reserve) : null;
    if (until === null) {
      const mark = this.reserveMarks.get(id);
      if (mark !== undefined && this.state.limited.get(id) === mark) this.state.limited.delete(id);
      this.reserveMarks.delete(id);
      return { until: null, movedTo: null };
    }
    if ((this.state.limited.get(id) ?? 0) < until) {
      this.state.limited.set(id, until);
      this.limitedAt.set(id, account.lastUsage?.at ?? now);
      // A window at 100% is a real limit, not one the reserve chose.
      if (codexSpentUntil(limits, now, 0) === null) this.reserveMarks.set(id, until);
      this.deps.log?.(`codex account ${account.name} reached its ${reserve}% reserve; kept aside until ${new Date(until).toISOString()}`);
    }
    if (!this.deps.switchOnLimit()) return { until, movedTo: null };
    const next = nextUsableAccount(this.deps.accounts(), configDir, this.state, now, this.deps.identityOf);
    if (!next) return { until, movedTo: null };
    const reason = `${reserve}% kept in reserve on ${account.name}`;
    for (const sessionId of this.deps.chatsOwning(configDir)) this.chats.move(sessionId, next.configDir, reason);
    if (accountKey(this.deps.defaultAccount()) === accountKey(configDir)) {
      this.state.lastSwitchAt = now;
      this.deps.setDefault(next.configDir, next.name, reason);
    }
    return { until, movedTo: next.name };
  }
}
