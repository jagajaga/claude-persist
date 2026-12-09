/**
 * Every account's plan limits, read directly, not only the active one's.
 *
 * Limits used to come only from a running chat, so only the account in use
 * ever had a reading -- and the code that kept it per account had lost its
 * caller, so Settings showed nothing for any of them. Claude Code's own
 * `/usage` asks Anthropic with the account's OAuth token; this does the same
 * for each account, read-only: it never refreshes or writes a token.
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import type { RateLimits, RateLimitWindowKind } from '@claude-persist/shared';
import { applyUsageResponse, toEpochMs } from './usage.js';

const USAGE_URL = 'https://api.anthropic.com/api/oauth/usage';

type Fetch = (url: string, init: { headers: Record<string, string> }) => Promise<{ status: number; json(): Promise<unknown> }>;

/** The account's Claude access token, or null when it has none (never signed in). */
export function accessTokenOf(configDir: string | null, homeDir = os.homedir()): string | null {
  const dir = configDir ?? path.join(homeDir, '.claude');
  try {
    const creds = JSON.parse(fs.readFileSync(path.join(dir, '.credentials.json'), 'utf8')) as {
      claudeAiOauth?: { accessToken?: unknown; expiresAt?: unknown };
    };
    const token = creds.claudeAiOauth?.accessToken;
    return typeof token === 'string' && token ? token : null;
  } catch {
    return null;
  }
}

/** The usage response as windows (percent and reset time), or null when it could not be read. */
export async function fetchAccountLimits(token: string, fetchImpl: Fetch = fetch as unknown as Fetch): Promise<RateLimits | null> {
  try {
    const r = await fetchImpl(USAGE_URL, {
      headers: { authorization: `Bearer ${token}`, 'anthropic-beta': 'oauth-2025-04-20', 'content-type': 'application/json' },
    });
    if (r.status !== 200) return null;
    const body = (await r.json()) as Record<string, unknown>;
    const windows = applyUsageResponse({ windows: {}, subscriptionType: null, available: true }, { rate_limits: body }).windows;
    return { ...windows, ...modelScopedWindows(body.limits) };
  } catch {
    return null;
  }
}

/**
 * The window a live chat reports each model's weekly limit under. Claude Code
 * names `seven_day_overage_included` "Fable limit".
 */
const MODEL_WINDOWS: Record<string, RateLimitWindowKind> = {
  fable: 'seven_day_overage_included',
  opus: 'seven_day_opus',
  sonnet: 'seven_day_sonnet',
};

/**
 * Weekly limits scoped to one model, from the answer's `limits` list.
 *
 * The Fable limit appears only there (`kind: weekly_scoped`, scope.model
 * "Fable"); the named window it would have is always null. Read defensively:
 * this list is newer than the named windows and not documented.
 */
export function modelScopedWindows(limits: unknown): RateLimits {
  const out: RateLimits = {};
  if (!Array.isArray(limits)) return out;
  for (const raw of limits) {
    if (!raw || typeof raw !== 'object') continue;
    const l = raw as { kind?: unknown; percent?: unknown; percent_precise?: unknown; resets_at?: unknown; scope?: { model?: { display_name?: unknown } | null } | null };
    if (l.kind !== 'weekly_scoped') continue;
    const model = l.scope?.model?.display_name;
    const kind = typeof model === 'string' ? MODEL_WINDOWS[model.toLowerCase()] : undefined;
    if (!kind) continue;
    const percent = typeof l.percent_precise === 'number' ? l.percent_precise : typeof l.percent === 'number' ? l.percent : null;
    if (percent === null) continue;
    out[kind] = { utilization: percent, resetsAt: toEpochMs(l.resets_at) ?? null, status: 'allowed' };
  }
  return out;
}
