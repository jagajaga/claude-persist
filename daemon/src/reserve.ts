// Keeping part of each account's plan unused.
//
// Running an account to its limit is what gets it refused, and an account
// refused again and again risks being blocked. So each account can keep a
// share in reserve: once its 5-hour or weekly usage reaches 100 - reserve,
// rotation treats it as spent until that window resets, and its chats move to
// an account that still has room.
import fs from 'node:fs';
import path from 'node:path';
import type { RateLimits, RateLimitWindowKind } from '@claude-persist/shared';
import { baseDir } from './paths.js';

/** The windows a reserve watches: the plan's own, not paid overage. */
export const RESERVE_WINDOWS: RateLimitWindowKind[] = ['five_hour', 'seven_day', 'seven_day_opus', 'seven_day_sonnet'];

export const MAX_RESERVE = 90;

/** A percent as stored: a whole number from 0 to MAX_RESERVE. */
export function clampReserve(percent: unknown): number {
  const n = typeof percent === 'number' && Number.isFinite(percent) ? Math.round(percent) : 0;
  return Math.min(MAX_RESERVE, Math.max(0, n));
}

/**
 * When the account may be used again, or null while it is within its share.
 * With several windows past the line, the latest reset: the account has room
 * only once all of them have reset.
 */
export function reserveReachedUntil(windows: RateLimits | undefined, reserve: number, now: number): number | null {
  if (!windows || reserve <= 0) return null;
  const line = 100 - reserve;
  let until: number | null = null;
  for (const kind of RESERVE_WINDOWS) {
    const w = windows[kind];
    if (!w || typeof w.utilization !== 'number' || w.utilization < line) continue;
    // A reading from before the window reset says nothing about now.
    if (w.resetsAt === null || w.resetsAt <= now) continue;
    until = until === null ? w.resetsAt : Math.max(until, w.resetsAt);
  }
  return until;
}

/** Each account's reserve, by accountKey(configDir), kept on disk. */
export class ReserveStore {
  private readonly percents = new Map<string, number>();

  constructor(private readonly file: string = path.join(baseDir, 'account-reserve.json')) {
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
      for (const [key, value] of Object.entries(raw ?? {})) {
        const p = clampReserve(value);
        if (p > 0) this.percents.set(key, p);
      }
    } catch {
      // none set yet
    }
  }

  get(key: string): number {
    return this.percents.get(key) ?? 0;
  }

  set(key: string, percent: unknown): number {
    const p = clampReserve(percent);
    if (p > 0) this.percents.set(key, p);
    else this.percents.delete(key);
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(this.file, JSON.stringify(Object.fromEntries(this.percents)));
    return p;
  }
}
