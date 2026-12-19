/**
 * `/mcp` for Claude Persist: the chat's MCP servers, and signing in to them,
 * from the phone or the VS Code panel.
 *
 * Typed in a chat, `/mcp` used to go to Claude Code, which answers it with one
 * line ("26 MCP servers: 4 connected, 22 not connected... Use /mcp in the
 * terminal for details") -- a terminal the phone does not have. The same
 * answers the terminal's panel shows come from the SDK's control requests on
 * the chat's live query, so they are asked here instead.
 *
 * Signing in, as Claude Code 2.1.348 does it (checked against a fake OAuth MCP
 * server): `mcp_authenticate` registers a client with a localhost redirect
 * (http://localhost:<port>/callback), listens on that port itself, and answers
 * `{ authUrl, requiresUserAction, callbackExpected, redirectScheme, state,
 * callbackPort }`. A browser on the same machine lands on that listener and
 * Claude Code finishes by itself, reconnecting the server. A browser anywhere
 * else -- the phone -- lands on a page that does not load; its address, pasted
 * back, goes to `mcp_oauth_callback_url`, which exchanges the code and stores
 * the tokens but does NOT reconnect: the server stays needs-auth until it is
 * reconnected, so submitCallback does that.
 */
import fs from 'node:fs';
import type { Engine, McpPanel, McpServerRow, McpSignIn, McpStatus } from '@claude-persist/shared';

/** The part of the SDK's Query that /mcp uses. Methods are optional: an older SDK lacks some. */
export interface McpControl {
  mcpServerStatus(): Promise<unknown[]>;
  reconnectMcpServer?(serverName: string): Promise<void>;
  toggleMcpServer?(serverName: string, enabled: boolean): Promise<void>;
  mcpAuthenticate?(serverName: string, redirectUri?: string): Promise<unknown>;
  mcpSubmitOAuthCallbackUrl?(serverName: string, callbackUrl: string): Promise<unknown>;
  mcpClearAuth?(serverName: string): Promise<unknown>;
}

export const CLAUDE_AI_NOTE = 'Sign in to it on claude.ai, under Settings › Connectors.';

/** `/mcp`, alone or with words after it; never a message that merely mentions it. */
export function isMcpCommand(text: string): boolean {
  return /^\/mcp(\s|$)/i.test(text.trim());
}

const STATUSES: readonly McpStatus[] = ['connected', 'failed', 'needs-auth', 'pending', 'disabled', 'configured'];

/** How the panel groups servers: what wants the owner first. */
export const STATUS_ORDER: readonly McpStatus[] = ['needs-auth', 'failed', 'pending', 'connected', 'disabled', 'configured'];

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v ? v : undefined;
}

function targetOf(config: Record<string, unknown> | undefined): string | undefined {
  if (!config) return undefined;
  const url = str(config.url);
  if (url) return url;
  const command = str(config.command);
  if (!command) return undefined;
  const args = Array.isArray(config.args) ? config.args.filter((a): a is string => typeof a === 'string') : [];
  return [command, ...args].join(' ');
}

/** One McpServerStatus from the SDK, as a row with the actions it can have here. */
export function toRow(raw: unknown): McpServerRow | null {
  if (!raw || typeof raw !== 'object') return null;
  const s = raw as Record<string, unknown>;
  const name = str(s.name);
  if (!name) return null;
  const status: McpStatus = STATUSES.includes(s.status as McpStatus) ? (s.status as McpStatus) : 'failed';
  const config = s.config && typeof s.config === 'object' ? (s.config as Record<string, unknown>) : undefined;
  const transport = str(config?.type) ?? (config?.command ? 'stdio' : undefined);
  const scope = str(s.scope) ?? str(s.source);
  const claudeAi = scope === 'claudeai' || transport === 'claudeai-proxy';
  // An in-process server the host registered (the task board) is ours, not the owner's to switch.
  const sdk = str(s.source) === 'sdk' || transport === 'sdk';
  const remote = transport === 'http' || transport === 'sse';
  const tools = Array.isArray(s.tools) ? s.tools.length : undefined;
  const row: McpServerRow = {
    name,
    status,
    ...(scope ? { scope } : {}),
    ...(transport ? { transport } : {}),
    ...(targetOf(config) ? { target: targetOf(config) } : {}),
    ...(str(s.error) ? { error: str(s.error) } : {}),
    ...(status === 'connected' && tools !== undefined ? { tools } : {}),
    canSignIn: remote && !claudeAi && status !== 'disabled',
    canSignOut: remote && !claudeAi && status === 'connected',
    // A claude.ai connector nobody signed in to at claude.ai fails every
    // reconnect the same way: offering one only produces an error.
    canReconnect: !sdk && status !== 'disabled' && !(claudeAi && status === 'needs-auth'),
    canToggle: !sdk,
  };
  if (claudeAi && (status === 'needs-auth' || status === 'failed')) row.note = CLAUDE_AI_NOTE;
  return row;
}

/** Rows grouped by STATUS_ORDER, alphabetical within a group. */
export function sortRows(rows: McpServerRow[]): McpServerRow[] {
  return [...rows].sort(
    (a, b) =>
      STATUS_ORDER.indexOf(a.status) - STATUS_ORDER.indexOf(b.status) ||
      a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }),
  );
}

/** "4 connected · 2 need sign-in · 1 failed", in the panel's order. */
export function summarize(rows: McpServerRow[]): string {
  if (rows.length === 0) return 'No MCP servers';
  const words: Record<McpStatus, [string, string]> = {
    'needs-auth': ['needs sign-in', 'need sign-in'],
    failed: ['failed', 'failed'],
    pending: ['connecting', 'connecting'],
    connected: ['connected', 'connected'],
    disabled: ['disabled', 'disabled'],
    configured: ['configured', 'configured'],
  };
  const parts: string[] = [];
  for (const status of STATUS_ORDER) {
    const n = rows.filter((r) => r.status === status).length;
    if (n) parts.push(`${n} ${words[status][n === 1 ? 0 : 1]}`);
  }
  return parts.join(' · ');
}

const CONTROL_TIMEOUT_MS = 30_000;

/** A control request that answers, or an error that says which one did not. */
async function withTimeout<T>(what: string, p: Promise<T>, ms = CONTROL_TIMEOUT_MS): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      p,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Claude Code did not answer ${what} within ${ms / 1000} s.`)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function need<K extends keyof McpControl>(q: McpControl, method: K): NonNullable<McpControl[K]> {
  const fn = q[method];
  if (typeof fn !== 'function') throw new Error(`This Claude Code version cannot do that from here (${String(method)}); use /mcp in a terminal.`);
  return (fn as (...a: unknown[]) => unknown).bind(q) as NonNullable<McpControl[K]>;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/**
 * The list as Claude Code sees it. `settleMs` waits that long for servers
 * still connecting, for a Claude Code that was only just started: at first
 * every remote server reads `pending`.
 */
export async function listServers(q: McpControl, settleMs = 0, pollMs = 400): Promise<McpServerRow[]> {
  const deadline = Date.now() + settleMs;
  for (;;) {
    const raw = await withTimeout('the MCP status request', q.mcpServerStatus());
    const rows = (Array.isArray(raw) ? raw : []).map(toRow).filter((r): r is McpServerRow => r !== null);
    if (!rows.some((r) => r.status === 'pending') || Date.now() >= deadline) return sortRows(rows);
    await sleep(pollMs);
  }
}

function rowOf(rows: McpServerRow[], name: string): McpServerRow {
  const row = rows.find((r) => r.name === name);
  if (!row) throw new Error(`No MCP server called "${name}" in this chat.`);
  return row;
}

export async function reconnect(q: McpControl, name: string): Promise<McpOutcome> {
  return thenList(q, () => withTimeout(`reconnecting "${name}"`, need(q, 'reconnectMcpServer')(name)));
}

/** Switch a server off or on, as the terminal's /mcp does. */
export async function setEnabled(q: McpControl, name: string, enabled: boolean): Promise<McpOutcome> {
  return thenList(q, () => withTimeout(`switching "${name}" ${enabled ? 'on' : 'off'}`, need(q, 'toggleMcpServer')(name, enabled)));
}

/** The list after an action, and why the action failed when it did. */
export interface McpOutcome {
  rows: McpServerRow[];
  error?: string;
}

/** Claude Code's terse refusals, in words the owner can act on. */
export function plainError(message: string): string {
  if (/server status:\s*needs-auth/i.test(message)) return 'It still needs signing in, so it could not connect.';
  return message;
}

/**
 * Do `act`, then answer the list. A reconnect or switch-on that cannot start
 * the server rejects with why ("Server status: needs-auth", ENOENT...), though
 * the server's state has moved on: the list is what is true, so it is still
 * answered, with the reason beside it.
 */
async function thenList(q: McpControl, act: () => Promise<unknown>): Promise<McpOutcome> {
  try {
    await act();
    return { rows: await listServers(q) };
  } catch (err) {
    const rows = await listServers(q).catch(() => null);
    if (!rows) throw err;
    return { rows, error: plainError(err instanceof Error ? err.message : String(err)) };
  }
}

export async function signIn(q: McpControl, name: string): Promise<McpSignIn> {
  const row = rowOf(await listServers(q), name);
  if (row.note === CLAUDE_AI_NOTE || row.scope === 'claudeai') throw new Error(CLAUDE_AI_NOTE);
  if (!row.canSignIn) throw new Error(`"${name}" is a ${row.transport ?? 'local'} server: it has no sign-in.`);
  const answer = (await withTimeout(`signing in to "${name}"`, need(q, 'mcpAuthenticate')(name))) as Record<string, unknown> | undefined;
  const authUrl = str(answer?.authUrl);
  if (!authUrl) {
    // Already signed in: Claude Code had a token and needed no browser.
    if (answer && answer.requiresUserAction === false) throw new Error(`"${name}" is already signed in. Reconnect it if it is not connected.`);
    throw new Error(`Claude Code gave no sign-in address for "${name}".`);
  }
  let redirectUri: string | undefined;
  try {
    redirectUri = new URL(authUrl).searchParams.get('redirect_uri') ?? undefined;
  } catch {
    // not a URL we can read; the browser will still follow it
  }
  return {
    server: name,
    authUrl,
    ...(redirectUri ? { redirectUri } : {}),
    ...(typeof answer?.callbackPort === 'number' ? { callbackPort: answer.callbackPort } : {}),
  };
}

/**
 * What a person pastes from an address bar, as the URL Claude Code wants:
 * spaces and line breaks dropped (a long address wraps when copied), quotes
 * and angle brackets around it removed, and the scheme a phone's address bar
 * hides put back.
 */
export function normalizeCallbackUrl(pasted: string): string {
  let url = pasted.replace(/\s+/g, '').replace(/^[<"'`]+|[>"'`]+$/g, '');
  if (!url) throw new Error('Paste the address your browser ended on after you signed in.');
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) url = `http://${url}`;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error('That is not a web address. Copy the whole address from the browser’s address bar.');
  }
  if (!parsed.searchParams.has('code') && !parsed.searchParams.has('error')) {
    throw new Error('That address has no sign-in code in it (no "code=..."). Copy the address the browser ended on after you approved.');
  }
  return parsed.toString();
}

/**
 * Hand the pasted address to Claude Code, then reconnect: it stores the
 * tokens and stops there. A refused address rejects; a reconnect that fails
 * after a good one answers the list with why, since the sign-in itself held.
 */
export async function submitCallback(q: McpControl, name: string, pasted: string): Promise<McpOutcome> {
  const url = normalizeCallbackUrl(pasted);
  await withTimeout(`finishing the sign-in to "${name}"`, need(q, 'mcpSubmitOAuthCallbackUrl')(name, url));
  return thenList(q, () => withTimeout(`reconnecting "${name}"`, need(q, 'reconnectMcpServer')(name)));
}

export async function signOut(q: McpControl, name: string): Promise<McpServerRow[]> {
  await withTimeout(`signing out of "${name}"`, need(q, 'mcpClearAuth')(name));
  return listServers(q);
}

export function panel(engine: Engine, servers: McpServerRow[], note?: string, error?: string): McpPanel {
  return { engine, servers, ...(note ? { note } : {}), ...(error ? { error } : {}) };
}

/**
 * Antigravity's MCP servers, read from its mcp_config.json (the daemon keeps
 * Claude's user-scope servers synced into it). Only what is configured: agy
 * runs them inside its own process and reports nothing about them to us, so
 * there is no status, sign-in or switch here.
 */
export function geminiPanel(configPath: string): McpPanel {
  let data: unknown;
  try {
    data = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  } catch (err) {
    const missing = (err as NodeJS.ErrnoException)?.code === 'ENOENT';
    return panel('gemini', [], missing
      ? 'Antigravity has no MCP servers configured on this server.'
      : `Antigravity's MCP config (${configPath}) could not be read.`);
  }
  const servers = (data as { mcpServers?: unknown })?.mcpServers;
  const rows: McpServerRow[] = [];
  if (servers && typeof servers === 'object') {
    for (const [name, raw] of Object.entries(servers as Record<string, unknown>)) {
      const c = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
      const url = str(c.serverUrl) ?? str(c.url) ?? str(c.httpUrl);
      const transport = url ? (str(c.type) ?? 'http') : 'stdio';
      const disabled = c.disabled === true;
      rows.push({
        name,
        status: disabled ? 'disabled' : 'configured',
        transport,
        ...(targetOf(url ? { url } : c) ? { target: targetOf(url ? { url } : c) } : {}),
        canSignIn: false,
        canSignOut: false,
        canReconnect: false,
        canToggle: false,
      });
    }
  }
  return panel(
    'gemini',
    sortRows(rows),
    'Antigravity runs these itself, so their live status and sign-in are not shown here. ' +
      'Servers copied from Claude use Claude’s sign-in: sign in from a Claude chat’s /mcp.',
  );
}

/**
 * A Codex chat's MCP servers: the ones its threads are given (Claude's
 * user-scope servers and its task board), with the startup state Codex last
 * reported for each while it runs the chat. Codex owns their connections, so
 * there is no sign-in or switch here.
 */
export function codexPanel(
  servers: Record<string, unknown>,
  status?: ReadonlyMap<string, { status: string; error?: string }>,
): McpPanel {
  const rows: McpServerRow[] = Object.entries(servers).map(([name, raw]) => {
    const c = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
    const url = str(c.url);
    const live = status?.get(name);
    const state: McpStatus =
      c.enabled === false
        ? 'disabled'
        : live?.status === 'ready'
          ? 'connected'
          : live?.status === 'failed'
            ? 'failed'
            : live?.status === 'starting'
              ? 'pending'
              : 'configured';
    const target = targetOf(url ? { url } : c);
    return {
      name,
      status: state,
      transport: url ? 'http' : 'stdio',
      ...(target ? { target } : {}),
      ...(state === 'failed' && live?.error ? { error: live.error } : {}),
      canSignIn: false,
      canSignOut: false,
      canReconnect: false,
      canToggle: false,
    };
  });
  return panel(
    'codex',
    sortRows(rows),
    'Codex runs these itself. Servers copied from Claude use Claude’s sign-in: sign in from a Claude chat’s /mcp.',
  );
}
