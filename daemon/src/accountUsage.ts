// Remembering what each account's limits looked like the last time we saw them.
//
// Usage is only ever read off a live query, so the daemon knows the numbers for
// exactly one account: the active one. The account menu wants them for all of
// them, to answer "which of these has room" before switching.
//
// So: record the active account's reading as it arrives, keep the last one per
// account, and let the UI say how old it is. A stale number with its age
// attached is useful; a stale number pretending to be current is not.
import fs from 'node:fs';
import path from 'node:path';
import type { CodexLimit, GeminiQuota, RateLimits } from '@claude-persist/shared';
import { baseDir } from './paths.js';

export interface AccountReading {
  windows: RateLimits;
  /** Epoch ms this reading was taken. */
  at: number;
}

export interface GeminiUsageReading {
  quotas: GeminiQuota[];
  /** Epoch ms this reading was taken. */
  at: number;
}

export interface CodexUsageReading {
  limits: CodexLimit[];
  /** Epoch ms this reading was taken. */
  at: number;
}

const FILE = path.join(baseDir, 'account-usage.json');
const CODEX_FILE = path.join(baseDir, 'codex-usage.json');
const GEMINI_FILE = path.join(baseDir, 'gemini-usage.json');

/** Persisted per-account reading cache keyed by accountKey(configDir). */
export class UsageCache<R extends { at: number }> {
  private readings = new Map<string, R>();
  /** Set once the file belongs to a newer daemon. */
  handedOver = false;

  constructor(
    private readonly file: string,
    private readonly payloadOf: (reading: R) => unknown,
  ) {
    this.load();
  }

  private load(): void {
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8')) as Record<string, R>;
      for (const [key, reading] of Object.entries(raw ?? {})) {
        if (reading && typeof reading.at === 'number') this.readings.set(key, reading);
      }
    } catch {
      // first run, or a file we cannot parse: start empty rather than fail
    }
  }

  private persist(): void {
    if (this.handedOver) return;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.writeFileSync(this.file, JSON.stringify(Object.fromEntries(this.readings)));
    } catch {
      // a reading is not worth failing a turn over
    }
  }

  get(key: string): R | undefined {
    return this.readings.get(key);
  }

  /** Record a reading; returns true when the payload actually changed. */
  recordReading(key: string, reading: R): boolean {
    const previous = this.readings.get(key);
    this.readings.set(key, reading);
    const changed = JSON.stringify(previous ? this.payloadOf(previous) : null) !== JSON.stringify(this.payloadOf(reading));
    if (changed) this.persist();
    return changed;
  }
}

export class AccountUsageStore extends UsageCache<AccountReading> {
  constructor(file: string = FILE) {
    super(file, (r) => r.windows);
  }

  record(key: string, windows: RateLimits, now = Date.now()): boolean {
    return this.recordReading(key, { windows, at: now });
  }
}

export class GeminiUsageStore extends UsageCache<GeminiUsageReading> {
  constructor(file: string = GEMINI_FILE) {
    super(file, (r) => r.quotas);
  }

  record(key: string, quotas: GeminiQuota[], now = Date.now()): boolean {
    return this.recordReading(key, { quotas, at: now });
  }
}

export class CodexUsageStore extends UsageCache<CodexUsageReading> {
  constructor(file: string = CODEX_FILE) {
    super(file, (r) => r.limits);
  }

  record(key: string, limits: CodexLimit[], now = Date.now()): boolean {
    return this.recordReading(key, { limits, at: now });
  }
}
