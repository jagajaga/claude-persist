import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { codexHomes, codexMcpServers, codexThreadConfig, shareCodexThreads, syncCodexSetup } from './codexSetup.js';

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

test('named homes share the default home’s threads; their own are moved over, auth.json stays theirs', (t) => {
  const root = tmp();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const shared = path.join(root, '.codex');
  const work = path.join(root, '.codex-accounts', 'work');
  const spare = path.join(root, '.codex-accounts', 'spare');
  fs.mkdirSync(path.join(shared, 'sessions', '2026', '12'), { recursive: true });
  fs.writeFileSync(path.join(shared, 'sessions', '2026', '12', 'a.jsonl'), 'default');
  fs.writeFileSync(path.join(shared, 'auth.json'), 'default-login');
  fs.mkdirSync(path.join(work, 'sessions', '2026', '12'), { recursive: true });
  fs.writeFileSync(path.join(work, 'sessions', '2026', '12', 'b.jsonl'), 'work');
  // A name the default already has is not overwritten: that folder stays the home's own.
  fs.writeFileSync(path.join(work, 'sessions', '2026', '12', 'a.jsonl'), 'clash');
  fs.writeFileSync(path.join(work, 'auth.json'), 'work-login');
  fs.mkdirSync(spare, { recursive: true });
  const logs: string[] = [];
  shareCodexThreads(shared, [shared, work, spare], (m) => logs.push(m));
  shareCodexThreads(shared, [shared, work, spare], (m) => logs.push(m)); // idempotent

  for (const dir of ['sessions', 'archived_sessions', 'thread-writer-locks']) {
    assert.ok(fs.lstatSync(path.join(spare, dir)).isSymbolicLink(), `spare ${dir}`);
    assert.equal(fs.realpathSync(path.join(spare, dir)), fs.realpathSync(path.join(shared, dir)));
    assert.ok(!fs.lstatSync(path.join(shared, dir)).isSymbolicLink(), `default ${dir}`);
  }
  assert.equal(fs.readFileSync(path.join(shared, 'sessions', '2026', '12', 'b.jsonl'), 'utf8'), 'work');
  assert.equal(fs.readFileSync(path.join(shared, 'sessions', '2026', '12', 'a.jsonl'), 'utf8'), 'default');
  assert.ok(!fs.lstatSync(path.join(work, 'sessions')).isSymbolicLink());
  assert.ok(logs.some((l) => /work.*kept its own sessions/.test(l)));
  assert.ok(fs.lstatSync(path.join(work, 'thread-writer-locks')).isSymbolicLink());
  assert.equal(fs.readFileSync(path.join(work, 'auth.json'), 'utf8'), 'work-login');
  assert.equal(fs.readFileSync(path.join(shared, 'auth.json'), 'utf8'), 'default-login');
});
