import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { codexHomes, codexMcpServers, codexThreadConfig, syncCodexSetup } from './codexSetup.js';
import { codexAppServerCommand, codexBinary } from './codexCommand.js';

function tmp(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'cp-codex-setup-'));
}

test('CLAUDE.md becomes AGENTS.md and the skills are linked, in every Codex home', (t) => {
  const root = tmp();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const claudeDir = path.join(root, '.claude');
  fs.mkdirSync(path.join(claudeDir, 'skills', 'review'), { recursive: true });
  fs.writeFileSync(path.join(claudeDir, 'skills', 'review', 'SKILL.md'), '# review');
  fs.writeFileSync(path.join(claudeDir, 'CLAUDE.md'), '# rules');
  fs.mkdirSync(path.join(root, '.codex-accounts', 'work'), { recursive: true });
  // The person's own AGENTS.md in one home is left alone.
  fs.mkdirSync(path.join(root, '.codex'), { recursive: true });
  fs.writeFileSync(path.join(root, '.codex', 'AGENTS.md'), 'mine');
  const homes = codexHomes(root);
  assert.deepEqual(homes, [path.join(root, '.codex'), path.join(root, '.codex-accounts', 'work')]);
  syncCodexSetup({ claudeDir, codexHomes: homes });
  assert.equal(fs.readFileSync(path.join(root, '.codex', 'AGENTS.md'), 'utf8'), 'mine');
  const work = path.join(root, '.codex-accounts', 'work');
  assert.equal(fs.realpathSync(path.join(work, 'AGENTS.md')), fs.realpathSync(path.join(claudeDir, 'CLAUDE.md')));
  for (const home of homes) assert.equal(fs.readFileSync(path.join(home, 'skills', 'review', 'SKILL.md'), 'utf8'), '# review');
  // A skill removed from Claude goes from Codex too.
  fs.rmSync(path.join(claudeDir, 'skills', 'review'), { recursive: true });
  syncCodexSetup({ claudeDir, codexHomes: homes });
  assert.equal(fs.existsSync(path.join(work, 'skills', 'review')), false);
});

test('Claude’s MCP servers become Codex config, with the sign-in they borrow and the board', (t) => {
  const root = tmp();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const claudeDir = path.join(root, '.claude');
  fs.mkdirSync(claudeDir, { recursive: true });
  const defaultClaudeJson = path.join(root, '.claude.json');
  fs.writeFileSync(
    defaultClaudeJson,
    JSON.stringify({
      mcpServers: {
        hands: { type: 'http', url: 'http://127.0.0.1:7/mcp' },
        local: { command: 'node', args: ['srv.js'], env: { A: '1' } },
        'bad.name': { command: 'x' },
      },
    }),
  );
  fs.writeFileSync(path.join(claudeDir, '.credentials.json'), JSON.stringify({ mcpOAuth: { 'hands|abc': { accessToken: 'tok', expiresAt: 1 } } }));
  const servers = codexMcpServers({ claudeDir, defaultClaudeJson, accountsDir: path.join(root, '.claude-accounts') }, 'http://127.0.0.1:9/board/s/mcp');
  assert.deepEqual(servers, {
    hands: { url: 'http://127.0.0.1:7/mcp', http_headers: { Authorization: 'Bearer tok' } },
    local: { command: 'node', args: ['srv.js'], env: { A: '1' } },
    taskboard: { url: 'http://127.0.0.1:9/board/s/mcp' },
  });
  assert.deepEqual(codexThreadConfig(servers), { project_doc_fallback_filenames: ['CLAUDE.md'], mcp_servers: servers });
  assert.deepEqual(codexThreadConfig({}), { project_doc_fallback_filenames: ['CLAUDE.md'] });
});

test('codex is found on PATH first, then where the server installs it', (t) => {
  const root = tmp();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const installed = path.join(root, '.claude-persist', 'codex', 'node_modules', '.bin', 'codex');
  fs.mkdirSync(path.dirname(installed), { recursive: true });
  fs.writeFileSync(installed, '#!/bin/sh\n', { mode: 0o755 });
  assert.equal(codexBinary({ PATH: '' }, root), installed);
  const onPath = path.join(root, 'bin', 'codex');
  fs.mkdirSync(path.dirname(onPath), { recursive: true });
  fs.writeFileSync(onPath, '#!/bin/sh\n', { mode: 0o755 });
  assert.equal(codexBinary({ PATH: path.join(root, 'bin') }, root), onPath);
  assert.equal(codexBinary({ PATH: '' }, path.join(root, 'nowhere')), null);
  assert.deepEqual(codexAppServerCommand('/h/.codex-accounts/w', onPath), { cmd: onPath, args: ['app-server'], env: { CODEX_HOME: '/h/.codex-accounts/w' } });
  assert.deepEqual(codexAppServerCommand(null, onPath), { cmd: onPath, args: ['app-server'] });
  assert.equal(codexAppServerCommand(null, null), null);
});
