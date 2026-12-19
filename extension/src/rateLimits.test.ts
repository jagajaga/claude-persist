import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  codexWindowLabel,
  formatAccountUsage,
  formatCodexAccountUsage,
  formatCodexLimitCompact,
  isCodexLimitExhausted,
  tightestCodexLimit,
  formatAge,
  formatGeminiAccountUsage,
  formatGeminiQuotaCompact,
  formatRelativeReset,
  formatStatusBarFallback,
  formatStatusBarText,
  formatTooltip,
  geminiWindowLabel,
  isGeminiQuotaExhausted,
  normalizeResetsAt,
  pickNextLimit,
  severityFor,
  tightestGeminiQuota,
  windowLabel,
} from './rateLimits';

// ---- normalizeResetsAt: the two resetsAt shapes -----------------------------

test('normalizeResetsAt: an epoch-ms number passes through', () => {
  assert.equal(normalizeResetsAt(1_700_000_000_000), 1_700_000_000_000);
});

test('normalizeResetsAt: an ISO 8601 string (init handshake shape) parses to the same instant', () => {
  const iso = '2024-01-01T00:00:00.000Z';
  assert.equal(normalizeResetsAt(iso), Date.parse(iso));
});

test('normalizeResetsAt: null/undefined/garbage all become null', () => {
  assert.equal(normalizeResetsAt(null), null);
  assert.equal(normalizeResetsAt(undefined), null);
  assert.equal(normalizeResetsAt('not a date'), null);
  assert.equal(normalizeResetsAt(NaN), null);
});

// ---- pickNextLimit: selection rule ------------------------------------------

test('pickNextLimit: highest utilization wins', () => {
  const next = pickNextLimit({
    five_hour: { utilization: 40, resetsAt: 1000 },
    seven_day: { utilization: 62, resetsAt: 2000 },
    seven_day_opus: { utilization: 10, resetsAt: 3000 },
  });
  assert.equal(next?.kind, 'seven_day');
  assert.equal(next?.utilization, 62);
});

test('pickNextLimit: a tie is broken by whichever resets soonest', () => {
  // Realistic epoch-ms values: anything under 1e11 is epoch seconds and gets
  // scaled, so toy numbers like 2000 can't stand in for timestamps.
  const soon = Date.parse('2026-08-03T11:00:00.000Z');
  const later = Date.parse('2026-08-03T12:00:00.000Z');
  const next = pickNextLimit({
    five_hour: { utilization: 80, resetsAt: later },
    seven_day: { utilization: 80, resetsAt: soon },
  });
  assert.equal(next?.kind, 'seven_day');
  assert.equal(next?.resetsAtMs, soon);
});

test('pickNextLimit: null and missing windows are ignored', () => {
  const next = pickNextLimit({
    five_hour: null,
    seven_day: { utilization: null, resetsAt: null },
    seven_day_opus: { utilization: 33, resetsAt: Date.parse('2026-08-03T12:00:00.000Z') },
  });
  assert.equal(next?.kind, 'seven_day_opus');
});

test('pickNextLimit: all-null (or empty) input returns null', () => {
  assert.equal(pickNextLimit({}), null);
  assert.equal(pickNextLimit(null), null);
  assert.equal(pickNextLimit(undefined), null);
  assert.equal(
    pickNextLimit({
      five_hour: { utilization: null, resetsAt: null },
      seven_day: null,
    }),
    null,
  );
});

test('pickNextLimit: a tie where one side has an unknown reset prefers the known one', () => {
  const next = pickNextLimit({
    five_hour: { utilization: 55, resetsAt: null },
    seven_day: { utilization: 55, resetsAt: 9000 },
  });
  assert.equal(next?.kind, 'seven_day');
});

test('pickNextLimit: mixed resetsAt shapes both normalise before comparison', () => {
  const isoLater = '2030-01-01T00:00:00.000Z';
  const next = pickNextLimit({
    five_hour: { utilization: 70, resetsAt: 1000 }, // epoch ms, very soon
    seven_day: { utilization: 70, resetsAt: isoLater }, // ISO string, far later
  });
  assert.equal(next?.kind, 'five_hour');
});

// ---- formatStatusBarText / windowLabel --------------------------------------

test('formatStatusBarText: null degrades to today\'s exact default text', () => {
  assert.equal(formatStatusBarText(null), '$(sparkle) Claude Persist');
});

test('formatStatusBarText: renders the compact window label and rounded percent', () => {
  assert.equal(
    formatStatusBarText({ kind: 'five_hour', utilization: 61.6, resetsAtMs: null, status: 'allowed' }),
    '$(sparkle) 5h 62%',
  );
});

test('windowLabel: every window kind gets a short label', () => {
  assert.equal(windowLabel('five_hour'), '5h');
  assert.equal(windowLabel('seven_day'), '7d');
  assert.equal(windowLabel('seven_day_opus'), '7d opus');
  assert.equal(windowLabel('seven_day_sonnet'), '7d sonnet');
  assert.equal(windowLabel('seven_day_overage_included'), '7d Fable');
  assert.equal(windowLabel('overage'), 'overage');
});

// ---- severityFor -------------------------------------------------------------

test('severityFor: no data is normal', () => {
  assert.equal(severityFor(null), 'normal');
});

test('severityFor: rejected status is always error, regardless of utilization', () => {
  assert.equal(
    severityFor({ kind: 'five_hour', utilization: 10, resetsAtMs: null, status: 'rejected' }),
    'error',
  );
});

test('severityFor: allowed_warning status is warning even at low utilization', () => {
  assert.equal(
    severityFor({ kind: 'five_hour', utilization: 5, resetsAtMs: null, status: 'allowed_warning' }),
    'warning',
  );
});

test('severityFor: utilization crossing the error threshold escalates even when status says allowed', () => {
  assert.equal(
    severityFor({ kind: 'five_hour', utilization: 95, resetsAtMs: null, status: 'allowed' }),
    'error',
  );
});

test('severityFor: utilization crossing the warning threshold escalates even when status says allowed', () => {
  assert.equal(
    severityFor({ kind: 'five_hour', utilization: 80, resetsAtMs: null, status: 'allowed' }),
    'warning',
  );
});

test('severityFor: comfortably under both thresholds is normal', () => {
  assert.equal(
    severityFor({ kind: 'five_hour', utilization: 20, resetsAtMs: null, status: 'allowed' }),
    'normal',
  );
});

// ---- formatRelativeReset -------------------------------------------------------

test('formatRelativeReset: unknown reset says so instead of guessing', () => {
  assert.equal(formatRelativeReset(null, 0), 'resets at an unknown time');
});

test('formatRelativeReset: hours and minutes both shown when both are nonzero', () => {
  const now = 0;
  const resetsAt = now + (2 * 60 + 10) * 60_000;
  assert.equal(formatRelativeReset(resetsAt, now), 'resets in 2h 10m');
});

test('formatRelativeReset: whole hours omit the minutes', () => {
  const now = 0;
  assert.equal(formatRelativeReset(now + 3 * 3_600_000, now), 'resets in 3h');
});

test('formatRelativeReset: under an hour shows minutes only', () => {
  const now = 0;
  assert.equal(formatRelativeReset(now + 15 * 60_000, now), 'resets in 15m');
});

test('formatRelativeReset: already past resets says so instead of a negative duration', () => {
  assert.equal(formatRelativeReset(-1, 0), 'resets any moment now');
});

// ---- formatTooltip -------------------------------------------------------------

test('formatTooltip: nothing reported yet falls back to the plain connected message', () => {
  assert.equal(formatTooltip({}, null), 'Connected to claude-persist daemon');
  assert.equal(formatTooltip(null, null), 'Connected to claude-persist daemon');
});

test('formatTooltip: lists every reported window with utilization and relative reset', () => {
  const now = Date.parse('2026-08-03T10:00:00.000Z');
  const text = formatTooltip(
    {
      five_hour: { utilization: 62, resetsAt: now + 60_000 },
      seven_day_opus: { utilization: 10, resetsAt: now + 3_600_000 },
    },
    null,
    now,
  );
  assert.equal(
    text,
    '5h: 62% — resets in 1m\n7d opus: 10% — resets in 1h',
  );
});

test('formatTooltip: subscription type is prepended when known', () => {
  const now = Date.parse('2026-08-03T10:00:00.000Z');
  const text = formatTooltip(
    { five_hour: { utilization: 62, resetsAt: now + 60_000 } },
    'max',
    now,
  );
  assert.equal(text, 'Plan: max\n5h: 62% — resets in 1m');
});

test('formatTooltip: windows with null utilization are skipped', () => {
  const text = formatTooltip(
    {
      five_hour: { utilization: null, resetsAt: null },
      seven_day: { utilization: 5, resetsAt: null },
    },
    null,
  );
  assert.equal(text, '7d: 5% — resets at an unknown time');
});

test('formatRelativeReset: long windows read in days, not dozens of hours', () => {
  const now = Date.UTC(2026, 7, 3, 12, 0, 0);
  const hours = (n: number) => now + n * 3600_000;
  assert.equal(formatRelativeReset(hours(72), now), 'resets in 3d');
  assert.equal(formatRelativeReset(hours(50), now), 'resets in 2d 2h');
  assert.equal(formatRelativeReset(hours(24), now), 'resets in 1d');
  // Below a day the hour/minute form still reads best.
  assert.equal(formatRelativeReset(hours(23), now), 'resets in 23h');
});

// ---- resetsAt units: the live push reports SECONDS, not milliseconds --------

/**
 * The bug: `SDKRateLimitInfo.resetsAt` is typed as a bare `number` and this code
 * documented and treated it as epoch milliseconds. A real observed value of
 * 1785766800 is epoch *seconds* — read as ms it lands in 1970, so every window
 * rendered "resets any moment now", permanently, for every user.
 */
test('normalizeResetsAt: an epoch-seconds number is scaled to milliseconds', () => {
  const seconds = 1785766800; // 2026-08-03T14:20:00Z, a real observed value
  assert.equal(normalizeResetsAt(seconds), seconds * 1000);
  assert.equal(new Date(normalizeResetsAt(seconds)!).toISOString(), '2026-08-03T14:20:00.000Z');
});

test('normalizeResetsAt: seconds and milliseconds for the same instant agree', () => {
  const ms = Date.parse('2026-08-03T14:20:00.000Z');
  assert.equal(normalizeResetsAt(ms / 1000), normalizeResetsAt(ms));
});

test('normalizeResetsAt: a seconds value renders as a future reset, not "any moment now"', () => {
  const now = Date.parse('2026-08-03T10:46:00.000Z');
  const resets = normalizeResetsAt(1785766800);
  assert.equal(formatRelativeReset(resets, now), 'resets in 3h 34m');
});

// ---- formatStatusBarFallback: something beats nothing ----------------------

/**
 * `utilization` is optional in SDKRateLimitInfo and in practice absent from the
 * live push, so pickNextLimit (which requires a number) returned null and the
 * status bar showed only its default label — indistinguishable from the feature
 * not existing.
 */
test('formatStatusBarFallback: shows the window and its reset when utilization is missing', () => {
  const now = Date.parse('2026-08-03T10:46:00.000Z');
  const text = formatStatusBarFallback(
    { five_hour: { utilization: null, resetsAt: 1785766800, status: 'allowed' } },
    now,
  );
  assert.equal(text, '$(sparkle) 5h resets in 3h 34m');
});

test('formatStatusBarFallback: a non-allowed status without a reset still says something', () => {
  const text = formatStatusBarFallback(
    { five_hour: { utilization: null, resetsAt: null, status: 'rejected' } },
    Date.now(),
  );
  assert.equal(text, '$(warning) 5h rejected');
});

test('formatStatusBarFallback: null when a window reports nothing usable at all', () => {
  assert.equal(
    formatStatusBarFallback({ five_hour: { utilization: null, resetsAt: null, status: 'allowed' } }, Date.now()),
    null,
  );
  assert.equal(formatStatusBarFallback({}, Date.now()), null);
  assert.equal(formatStatusBarFallback(null, Date.now()), null);
});

test('formatStatusBarFallback: defers to pickNextLimit when a utilization exists', () => {
  // Windows WITH a utilization are pickNextLimit's job; the fallback skips them
  // so the two can never disagree about which window to show.
  assert.equal(
    formatStatusBarFallback({ five_hour: { utilization: 42, resetsAt: 1785766800, status: 'allowed' } }, Date.now()),
    null,
  );
});

test('formatStatusBarFallback: follows WINDOW_ORDER, five_hour first', () => {
  const now = Date.parse('2026-08-03T10:46:00.000Z');
  const text = formatStatusBarFallback(
    {
      seven_day: { utilization: null, resetsAt: 1785766800, status: 'allowed' },
      five_hour: { utilization: null, resetsAt: 1785770400, status: 'allowed' },
    },
    now,
  );
  assert.match(text ?? '', /^\$\(sparkle\) 5h/);
});

// ---------------------------------------------------------------------------
// The limit reading beside each account in the picker
// ---------------------------------------------------------------------------

const reading = (windows: Record<string, unknown>, at: number) =>
  ({ windows, at }) as Parameters<typeof formatAccountUsage>[0];
const NOW = Date.parse('2026-08-30T22:00:00Z');

test('formatAccountUsage: the active account shows its reading with no age', () => {
  const label = formatAccountUsage(
    reading({ seven_day: { utilization: 21, resets_at: null, status: 'allowed' } }, NOW - 60_000),
    NOW,
    true,
  );
  assert.equal(label, '7d 21%');
});

/** Every other account's number was taken at some point in the past. */
test('formatAccountUsage: an inactive account carries how old its reading is', () => {
  const label = formatAccountUsage(
    reading({ seven_day: { utilization: 88, resets_at: null, status: 'allowed' } }, NOW - 2 * 3600_000),
    NOW,
    false,
  );
  assert.equal(label, '7d 88% · 2h ago');
});

test('formatAccountUsage: the window that bites first is the one shown', () => {
  const label = formatAccountUsage(
    reading(
      {
        five_hour: { utilization: 90, resets_at: null, status: 'allowed' },
        seven_day: { utilization: 30, resets_at: null, status: 'allowed' },
      },
      NOW,
    ),
    NOW,
    true,
  );
  assert.match(label ?? '', /^5h 90%/);
});

test('formatAccountUsage: an account never seen has nothing to say', () => {
  assert.equal(formatAccountUsage(null, NOW, false), null);
  assert.equal(formatAccountUsage(undefined, NOW, true), null);
});

/** No utilization anywhere still beats showing nothing, if a reset is known. */
test('formatAccountUsage: falls back to what the window does say', () => {
  const label = formatAccountUsage(
    reading({ five_hour: { utilization: null, resets_at: new Date(NOW + 3600_000).toISOString(), status: 'rejected' } }, NOW),
    NOW,
    true,
  );
  assert.ok(label && label.length > 0);
  assert.doesNotMatch(label, /\$\(/, 'the status-bar icon must not leak into a menu row');
});

test('formatAge: reads at the scale a person judges staleness on', () => {
  assert.equal(formatAge(NOW, NOW), 'just now');
  assert.equal(formatAge(NOW - 30 * 60_000, NOW), '30m ago');
  assert.equal(formatAge(NOW - 5 * 3600_000, NOW), '5h ago');
  assert.equal(formatAge(NOW - 3 * 86400_000, NOW), '3d ago');
  assert.equal(formatAge(NOW + 60_000, NOW), 'just now', 'a clock skew is not a negative age');
});

// ---------------------------------------------------------------------------
// Gemini quota labels in the engine and account picker
// ---------------------------------------------------------------------------

const gQuota = (window: string, remaining: number, group = 'Gemini Models', resetsAt: number | null = null) => ({
  group,
  window,
  remaining,
  resetsAt,
});

test('geminiWindowLabel shortens Antigravity window labels uniformly', () => {
  assert.equal(geminiWindowLabel('Five Hour Limit'), '5h');
  assert.equal(geminiWindowLabel('Weekly Limit'), '7d');
  assert.equal(geminiWindowLabel('Daily Limit'), '1d');
  assert.equal(geminiWindowLabel('Monthly Cap'), 'Monthly Cap');
});

test('tightestGeminiQuota and formatGeminiQuotaCompact pick the lowest remaining quota', () => {
  assert.equal(tightestGeminiQuota([]), null);
  assert.equal(formatGeminiQuotaCompact(null), null);

  const quotas = [
    gQuota('Weekly Limit', 82),
    gQuota('Five Hour Limit', 14.4),
  ];
  assert.equal(tightestGeminiQuota(quotas)?.window, 'Five Hour Limit');
  assert.equal(formatGeminiQuotaCompact(quotas), '5h 14% left');
});

test('the Gemini label ignores the Claude-and-GPT bucket while a Gemini bucket is reported', () => {
  const quotas = [gQuota('Weekly Limit', 80), gQuota('Weekly Limit', 0, 'Claude and GPT models')];
  assert.equal(formatGeminiQuotaCompact(quotas), '7d 80% left');
  assert.equal(isGeminiQuotaExhausted(quotas), false);
  // With no Gemini bucket at all, whatever is reported is still shown.
  assert.equal(formatGeminiQuotaCompact([gQuota('Weekly Limit', 0, 'Claude and GPT models')]), '7d 0% left');
});

test('isGeminiQuotaExhausted flags 0% remaining after rounding', () => {
  assert.equal(isGeminiQuotaExhausted([]), false);
  assert.equal(isGeminiQuotaExhausted([gQuota('Weekly Limit', 1)]), false);
  assert.equal(isGeminiQuotaExhausted([gQuota('Weekly Limit', 0.4)]), true);
  assert.equal(isGeminiQuotaExhausted([gQuota('Five Hour Limit', 0), gQuota('Weekly Limit', 80)]), true);
});

test('formatGeminiAccountUsage omits age for the active account and shows age when inactive', () => {
  const reading = { quotas: [gQuota('Weekly Limit', 75)], at: NOW - 2 * 3600_000 };
  assert.equal(formatGeminiAccountUsage(reading, NOW, true), '7d 75% left');
  assert.equal(formatGeminiAccountUsage(reading, NOW, false), '7d 75% left · 2h ago');
  assert.equal(formatGeminiAccountUsage(null, NOW, true), null);
  assert.equal(formatGeminiAccountUsage({ quotas: [], at: NOW }, NOW, false), null);
});

const cLimit = (window: string, usedPercent: number, resetsAt: number | null = null) => ({
  window,
  label: window,
  usedPercent,
  resetsAt,
});

test('codexWindowLabel shortens Codex window ids like Claude and Gemini labels', () => {
  assert.equal(codexWindowLabel('five_hour'), '5h');
  assert.equal(codexWindowLabel('weekly'), '7d');
  assert.equal(codexWindowLabel('minutes_90'), '90m');
  assert.equal(codexWindowLabel('minutes_120'), '2h');
  assert.equal(codexWindowLabel('minutes_2880'), '2d');
  assert.equal(codexWindowLabel('monthly'), 'monthly');
});

test('tightestCodexLimit and formatCodexLimitCompact pick the most used window', () => {
  assert.equal(tightestCodexLimit([]), null);
  assert.equal(formatCodexLimitCompact(null), null);
  const limits = [cLimit('weekly', 21.4), cLimit('five_hour', 64.6)];
  assert.equal(tightestCodexLimit(limits)?.window, 'five_hour');
  assert.equal(formatCodexLimitCompact(limits), '5h 65%');
  // A tie goes to the window that resets first.
  const tie = [cLimit('weekly', 50, NOW + 3 * 86_400_000), cLimit('five_hour', 50, NOW + 3600_000)];
  assert.equal(tightestCodexLimit(tie)?.window, 'five_hour');
});

test('isCodexLimitExhausted flags a window that is used up', () => {
  assert.equal(isCodexLimitExhausted([]), false);
  assert.equal(isCodexLimitExhausted([cLimit('weekly', 99)]), false);
  assert.equal(isCodexLimitExhausted([cLimit('five_hour', 100), cLimit('weekly', 30)]), true);
  assert.equal(isCodexLimitExhausted([cLimit('weekly', 99.6)]), true);
});

test('formatCodexAccountUsage omits age for the active account and shows age when inactive', () => {
  const reading = { limits: [cLimit('weekly', 75)], at: NOW - 2 * 3600_000 };
  assert.equal(formatCodexAccountUsage(reading, NOW, true), '7d 75%');
  assert.equal(formatCodexAccountUsage(reading, NOW, false), '7d 75% · 2h ago');
  assert.equal(formatCodexAccountUsage(null, NOW, true), null);
  assert.equal(formatCodexAccountUsage({ limits: [], at: NOW }, NOW, false), null);
});
