import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  CLAUDE_AI_NOTE,
  geminiPanel,
  isMcpCommand,
  listServers,
  normalizeCallbackUrl,
  reconnect,
  setEnabled,
  signIn,
  signOut,
  sortRows,
  submitCallback,
  plainError,
  summarize,
  toRow,
  type McpControl,
} from './mcpPanel.js';

/**
 * A Claude Code as it behaved against a fake OAuth MCP server (2.1.348):
 * mcp_authenticate answers an authorization URL with a localhost redirect;
 * the pasted callback is checked against the flow's state, exchanged and
 * stored, and the server stays needs-auth until it is reconnected.
 */
class FakeClaude implements McpControl {
  servers: Array<Record<string, unknown>> = [
    { name: 'acme-docs', status: 'needs-auth', scope: 'user', config: { type: 'http', url: 'https://mcp.example.com/acme' } },
    { name: 'broken', status: 'failed', scope: 'project', error: 'ENOENT: no such file or directory', config: { type: 'stdio', command: '/opt/missing', args: ['--serve'] } },
    { name: 'Linear', status: 'needs-auth', scope: 'claudeai', config: { type: 'claudeai-proxy', url: 'https://mcp.example.com/linear', id: 'x' } },
    { name: 'board', status: 'connected', source: 'sdk', config: { type: 'sdk', name: 'board' }, tools: [{ name: 'update' }] },
    { name: 'files', status: 'connected', scope: 'user', config: { type: 'stdio', command: 'files-mcp' }, tools: [{ name: 'a' }, { name: 'b' }] },
  ];
  calls: string[] = [];
  flow: { server: string; state: string } | null = null;
  tokens = new Set<string>();

  private get(name: string): Record<string, unknown> {
    const s = this.servers.find((x) => x.name === name);
    if (!s) throw new Error(`Server not found: ${name}`);
    return s;
  }
  async mcpServerStatus(): Promise<unknown[]> {
    return this.servers.map((s) => ({ ...s }));
  }
  async reconnectMcpServer(name: string): Promise<void> {
    this.calls.push(`reconnect ${name}`);
    const s = this.get(name);
    if ((s.config as { type: string }).type !== 'http') return;
    s.status = this.tokens.has(name) ? 'connected' : 'needs-auth';
    if (s.status === 'needs-auth') throw new Error('Server status: needs-auth');
  }
  async toggleMcpServer(name: string, enabled: boolean): Promise<void> {
    this.calls.push(`toggle ${name} ${enabled}`);
    const s = this.get(name);
    if (!enabled) {
      s.status = 'disabled';
      return;
    }
    if (name === 'broken') {
      s.status = 'failed';
      throw new Error('ENOENT: no such file or directory');
    }
    s.status = 'connected';
  }
  async mcpAuthenticate(name: string): Promise<unknown> {
    this.calls.push(`authenticate ${name}`);
    this.get(name);
    this.flow = { server: name, state: 'st4te' };
    return {
      authUrl: `https://auth.example.com/authorize?client_id=c1&redirect_uri=${encodeURIComponent('http://localhost:52461/callback')}&state=st4te`,
      requiresUserAction: true,
      callbackExpected: true,
      redirectScheme: 'localhost',
      state: 'st4te',
      callbackPort: 52461,
    };
  }
  async mcpSubmitOAuthCallbackUrl(name: string, url: string): Promise<unknown> {
    this.calls.push(`callback ${name} ${url}`);
    if (!this.flow || this.flow.server !== name) throw new Error(`No active OAuth flow for server: ${name}`);
    const u = new URL(url);
    if (!u.searchParams.get('code')) throw new Error('Invalid callback URL: missing authorization code.');
    if (u.searchParams.get('state') !== this.flow.state) throw new Error('Callback URL not accepted: OAuth state mismatch');
    this.flow = null;
    this.tokens.add(name);
    return undefined; // and no reconnect: the server is still needs-auth
  }
  async mcpClearAuth(name: string): Promise<unknown> {
    this.calls.push(`clear ${name}`);
    this.tokens.delete(name);
    this.get(name).status = 'needs-auth';
    return {};
  }
}

test('/mcp is recognised alone or with words after it, and nothing else is', () => {
  for (const yes of ['/mcp', ' /MCP ', '/mcp reconnect acme', '/mcp\n']) assert.ok(isMcpCommand(yes), yes);
  for (const no of ['/mcpx', 'hello /mcp', 'mcp', '/ mcp', '/compact']) assert.ok(!isMcpCommand(no), no);
});

test('rows say what can be done: claude.ai connectors sign in at claude.ai, the host’s own server is left alone', async () => {
  const rows = await listServers(new FakeClaude());
  const by = Object.fromEntries(rows.map((r) => [r.name, r]));
  assert.deepEqual(
    { signIn: by['acme-docs'].canSignIn, out: by['acme-docs'].canSignOut, transport: by['acme-docs'].transport, target: by['acme-docs'].target },
    { signIn: true, out: false, transport: 'http', target: 'https://mcp.example.com/acme' },
  );
  assert.equal(by.Linear.canSignIn, false);
  assert.equal(by.Linear.note, CLAUDE_AI_NOTE);
  assert.equal(by.Linear.canReconnect, false, 'reconnecting an unsigned claude.ai connector can only fail');
  assert.equal(by['acme-docs'].canReconnect, true);
  // Known by its scope too, whatever transport a CLI reports for it.
  assert.equal(toRow({ name: 'z', status: 'needs-auth', scope: 'claudeai', config: { type: 'http', url: 'https://mcp.example.com/z' } })?.canSignIn, false);
  assert.equal(by.board.canToggle, false);
  assert.equal(by.board.canReconnect, false);
  assert.equal(by.broken.canSignIn, false, 'a stdio server has no sign-in');
  assert.equal(by.broken.target, '/opt/missing --serve');
  assert.equal(by.files.tools, 2);
});

test('servers are grouped with what needs the owner first', async () => {
  const rows = await listServers(new FakeClaude());
  assert.deepEqual(rows.map((r) => r.name), ['acme-docs', 'Linear', 'broken', 'board', 'files']);
  assert.equal(summarize(rows), '2 need sign-in · 1 failed · 2 connected');
  assert.equal(summarize([]), 'No MCP servers');
});

test('an unknown status from a newer CLI still shows, as failed, rather than vanishing', () => {
  const row = toRow({ name: 'x', status: 'quarantined' });
  assert.equal(row?.status, 'failed');
  assert.equal(toRow({ status: 'connected' }), null);
  assert.deepEqual(sortRows([toRow({ name: 'b', status: 'disabled' })!, toRow({ name: 'a', status: 'pending' })!]).map((r) => r.name), ['a', 'b']);
});

test('sign-in end to end: address, pasted callback, reconnect, connected', async () => {
  const claude = new FakeClaude();
  const start = await signIn(claude, 'acme-docs');
  assert.equal(start.redirectUri, 'http://localhost:52461/callback');
  assert.equal(start.callbackPort, 52461);
  assert.match(start.authUrl, /^https:\/\/auth\.example\.com\/authorize\?/);
  // What a phone's address bar shows: no scheme, and wrapped when copied.
  const { rows, error } = await submitCallback(claude, 'acme-docs', '  localhost:52461/callback?code=abc\n&state=st4te ');
  assert.equal(error, undefined);
  assert.equal(rows.find((r) => r.name === 'acme-docs')?.status, 'connected');
  assert.deepEqual(claude.calls.slice(-2), ['callback acme-docs http://localhost:52461/callback?code=abc&state=st4te', 'reconnect acme-docs']);
});

test('a callback from another attempt is refused with Claude Code’s reason, and nothing is reconnected', async () => {
  const claude = new FakeClaude();
  await signIn(claude, 'acme-docs');
  await assert.rejects(submitCallback(claude, 'acme-docs', 'http://localhost:52461/callback?code=abc&state=old'), /state mismatch/);
  assert.ok(!claude.calls.includes('reconnect acme-docs'));
});

test('a pasted address with no code is refused before Claude Code is asked', async () => {
  const claude = new FakeClaude();
  await signIn(claude, 'acme-docs');
  await assert.rejects(submitCallback(claude, 'acme-docs', 'http://localhost:52461/callback'), /no sign-in code/);
  await assert.rejects(submitCallback(claude, 'acme-docs', '   '), /Paste the address/);
  assert.equal(claude.calls.filter((c) => c.startsWith('callback')).length, 0);
  assert.equal(normalizeCallbackUrl('<http://localhost:1/callback?error=access_denied>'), 'http://localhost:1/callback?error=access_denied');
});

test('a claude.ai connector is never sent to Claude Code’s sign-in', async () => {
  const claude = new FakeClaude();
  await assert.rejects(signIn(claude, 'Linear'), /claude\.ai/);
  await assert.rejects(signIn(claude, 'broken'), /no sign-in/);
  await assert.rejects(signIn(claude, 'nope'), /No MCP server called "nope"/);
  assert.ok(!claude.calls.some((c) => c.startsWith('authenticate')));
});

test('reconnect, switch off and on, and sign out answer the list as it now is', async () => {
  const claude = new FakeClaude();
  claude.tokens.add('acme-docs');
  assert.equal((await reconnect(claude, 'acme-docs')).rows.find((r) => r.name === 'acme-docs')?.status, 'connected');
  const off = await setEnabled(claude, 'files', false);
  assert.equal(off.rows.find((r) => r.name === 'files')?.status, 'disabled');
  assert.equal(off.rows.find((r) => r.name === 'files')?.canReconnect, false);
  assert.equal((await setEnabled(claude, 'files', true)).rows.find((r) => r.name === 'files')?.status, 'connected');
  const out = await signOut(claude, 'acme-docs');
  assert.equal(out.find((r) => r.name === 'acme-docs')?.status, 'needs-auth');
});

test('reconnecting a server that still needs sign-in says so beside the list', async () => {
  const out = await reconnect(new FakeClaude(), 'acme-docs');
  assert.equal(out.error, 'It still needs signing in, so it could not connect.');
  assert.equal(out.rows.find((r) => r.name === 'acme-docs')?.status, 'needs-auth');
});

test('switching on a server that cannot start says why and still answers the list', async () => {
  const claude = new FakeClaude();
  await setEnabled(claude, 'broken', false);
  const on = await setEnabled(claude, 'broken', true);
  assert.match(on.error ?? '', /ENOENT/);
  assert.equal(on.rows.find((r) => r.name === 'broken')?.status, 'failed');
});

test('a just-started Claude Code is given time to finish connecting', async () => {
  const claude = new FakeClaude();
  claude.servers = [{ name: 'acme-docs', status: 'pending', config: { type: 'http', url: 'https://mcp.example.com/acme' } }];
  setTimeout(() => (claude.servers[0].status = 'needs-auth'), 60);
  assert.equal((await listServers(claude, 2000, 20))[0].status, 'needs-auth');
  claude.servers[0].status = 'pending';
  assert.equal((await listServers(claude, 0))[0].status, 'pending', 'without settling it answers at once');
});

test('an SDK without a control says so instead of throwing a TypeError', async () => {
  const old: McpControl = { mcpServerStatus: async () => [{ name: 'a', status: 'needs-auth', config: { type: 'http', url: 'https://x.example' } }] };
  await assert.rejects(signIn(old, 'a'), /cannot do that from here/);
});

test('a Gemini chat lists Antigravity’s configured servers, with nothing offered it cannot do', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-mcp-gemini-'));
  const file = path.join(dir, 'mcp_config.json');
  assert.match(geminiPanel(file).note ?? '', /no MCP servers configured/);
  fs.writeFileSync(file, JSON.stringify({ mcpServers: { docs: { serverUrl: 'https://mcp.example.com/docs' }, local: { command: 'tool', args: ['-v'] }, off: { command: 'x', disabled: true } } }));
  const p = geminiPanel(file);
  assert.equal(p.engine, 'gemini');
  assert.deepEqual(p.servers.map((r) => [r.name, r.status, r.target]), [
    ['off', 'disabled', 'x'],
    ['docs', 'configured', 'https://mcp.example.com/docs'],
    ['local', 'configured', 'tool -v'],
  ]);
  assert.ok(p.servers.every((r) => !r.canSignIn && !r.canToggle && !r.canReconnect));
  fs.writeFileSync(file, '{not json');
  assert.match(geminiPanel(file).note ?? '', /could not be read/);
});

test('a refusal for want of sign-in is said in plain words', () => {
  assert.equal(plainError('Server status: needs-auth'), 'It still needs signing in, so it could not connect.');
  assert.equal(plainError('spawn x ENOENT'), 'spawn x ENOENT');
});
