/**
 * Which account each chat runs on, and moving a chat when its account is
 * refused.
 *
 * Every chat used to share one active account, so one chat reaching a limit
 * moved all of them, and every chat working at the time was stopped mid-turn.
 * Now a chat has an account of its own: a limit moves the chat that met it,
 * and the others carry on where they are. A chat without one of its own runs
 * on the default, the account chosen for every chat.
 */
import type { AccountInfo } from '@claude-persist/shared';
import { accountForRetry, accountKey, nextUsableAccount, planAfterLimit, type RotatableAccount, type RotationState } from './rotation.js';

export interface ChatAccountsDeps<T extends RotatableAccount = AccountInfo> {
  accounts(): T[];
  /** The default account's config dir. */
  defaultAccount(): string | null;
  /** The account a chat was given; undefined when it follows the default. */
  ownAccount(sessionId: string): string | null | undefined;
  /** Give a chat its own account, and stop its live query so the next turn starts there. */
  setOwnAccount(sessionId: string, configDir: string | null, name: string, reason: string): void;
  rotation: RotationState;
  identityOf(account: T): string;
  switchOnLimit(): boolean;
  settleMs: number;
  now?(): number;
}

export class ChatAccounts<T extends RotatableAccount = AccountInfo> {
  /** When each chat last moved: one move is let settle before another. */
  private readonly movedAt = new Map<string, number>();

  constructor(private readonly deps: ChatAccountsDeps<T>) {}

  /** The config dir a chat runs on: its own while that account exists, else the default. */
  of(sessionId: string): string | null {
    const own = this.deps.ownAccount(sessionId);
    if (own !== undefined && this.find(own)) return own;
    return this.deps.defaultAccount();
  }

  /** Put a chat on an account. Returns the account's name. */
  move(sessionId: string, configDir: string | null, reason: string): string {
    const name = this.find(configDir)?.name ?? String(configDir);
    this.movedAt.set(sessionId, this.now());
    this.deps.setOwnAccount(sessionId, configDir, name, reason);
    return name;
  }

  /** The chat's account refused it for a limit: move it if there is somewhere to go, and say when to try again. */
  limited(sessionId: string, ownResetAt: number): { retryAt: number; switchedTo: string | null; why: string } {
    const now = this.now();
    const current = this.of(sessionId);
    // Keyed by who is signed in: two folders with one login share one quota.
    this.deps.rotation.limited.set(this.identity(current), ownResetAt);
    const plan = planAfterLimit({
      accounts: this.deps.accounts(),
      current,
      state: this.stateFor(sessionId),
      now,
      ownResetAt,
      enabled: this.deps.switchOnLimit(),
      identityOf: this.deps.identityOf,
    });
    if (!plan.switchTo) return { retryAt: plan.retryAt, switchedTo: null, why: plan.why };
    return { retryAt: plan.retryAt, switchedTo: this.move(sessionId, plan.switchTo.configDir, 'rate limit on its account'), why: plan.why };
  }

  /** The chat's login stopped working: mark it, and move the chat if another works. */
  loginFailed(sessionId: string): { retryAt: number; switchedTo: string | null } {
    const current = this.of(sessionId);
    this.deps.rotation.unusable.add(this.identity(current));
    if (!this.deps.switchOnLimit()) return { retryAt: 0, switchedTo: null };
    const next = nextUsableAccount(this.deps.accounts(), current, this.deps.rotation, this.now(), this.deps.identityOf);
    if (!next) return { retryAt: 0, switchedTo: null };
    return { retryAt: this.now() + this.deps.settleMs, switchedTo: this.move(sessionId, next.configDir, 'login expired on its account') };
  }

  /** A queued retry is due: put the chat on an account with room, if its own has none. */
  beforeRetry(sessionId: string): string | null {
    const now = this.now();
    for (const [key, until] of this.deps.rotation.limited) if (until <= now) this.deps.rotation.limited.delete(key);
    const target = accountForRetry(this.deps.accounts(), this.of(sessionId), this.deps.rotation, now, this.deps.switchOnLimit(), this.deps.identityOf);
    return target ? this.move(sessionId, target.configDir, 'its limit has ended') : null;
  }

  private stateFor(sessionId: string): RotationState {
    return { ...this.deps.rotation, lastSwitchAt: this.movedAt.get(sessionId) ?? 0 };
  }

  private find(configDir: string | null): T | undefined {
    return this.deps.accounts().find((a) => accountKey(a.configDir) === accountKey(configDir));
  }

  private identity(configDir: string | null): string {
    const account = this.find(configDir);
    return account ? this.deps.identityOf(account) : accountKey(configDir);
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }
}
