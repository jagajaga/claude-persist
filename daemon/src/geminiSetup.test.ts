import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { discoverClaudeSkills, resolveMcpAccessToken, syncGeminiSetup } from './geminiSetup.js';

function makeEnv() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-gem-setup-'));
  const claudeDir = path.join(root, '.claude');
  const accountsDir = path.join(root, '.claude-accounts');
  const geminiConfigDir = path.join(root, '.gemini', 'config');
  fs.mkdirSync(claudeDir, { recursive: true });
  return {
    root,
    claudeDir,
    accountsDir,
    geminiConfigDir,
    paths: {
      claudeDir,
      defaultClaudeJson: path.join(root, '.claude.json'),
      accountsDir,
      geminiConfigDir,
    },
    readJson: (f: string) => JSON.parse(fs.readFileSync(f, 'utf8')) as Record<string, unknown>,
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

test('rules: symlinks CLAUDE.md and rules/*.md, skips ._ files, repairs broken links, keeps user files', (t) => {
  const env = makeEnv();
  t.after(env.cleanup);

  fs.mkdirSync(path.join(env.claudeDir, 'rules'), { recursive: true });
  fs.writeFileSync(path.join(env.claudeDir, 'CLAUDE.md'), '# main rules\n');
  fs.writeFileSync(path.join(env.claudeDir, 'rules', 'alpha.md'), '# alpha\n');
  fs.writeFileSync(path.join(env.claudeDir, 'rules', 'beta.md'), '# beta\n');
  fs.writeFileSync(path.join(env.claudeDir, 'rules', '._alpha.md'), 'appledouble');
  fs.writeFileSync(path.join(env.claudeDir, 'rules', 'notes.txt'), 'not markdown');

  // Pre-existing user non-symlink file and a broken symlink at destination.
  fs.mkdirSync(path.join(env.geminiConfigDir, 'rules'), { recursive: true });
  fs.writeFileSync(path.join(env.geminiConfigDir, 'rules', 'beta.md'), '# user beta\n');
  fs.symlinkSync('/nonexistent/broken-claude.md', path.join(env.geminiConfigDir, 'GEMINI.md'));
  fs.symlinkSync('/nonexistent/broken-alpha.md', path.join(env.geminiConfigDir, 'rules', 'alpha.md'));
  // Dangling symlink pointing inside claudeDir for a deleted rule is pruned; user link elsewhere stays.
  fs.symlinkSync(path.join(env.claudeDir, 'rules', 'deleted.md'), path.join(env.geminiConfigDir, 'rules', 'deleted.md'));
  fs.symlinkSync('/elsewhere/user-custom.md', path.join(env.geminiConfigDir, 'rules', 'user-custom.md'));

  syncGeminiSetup(env.paths);

  assert.equal(fs.lstatSync(path.join(env.geminiConfigDir, 'GEMINI.md')).isSymbolicLink(), true);
  assert.equal(fs.readFileSync(path.join(env.geminiConfigDir, 'GEMINI.md'), 'utf8'), '# main rules\n');
  assert.equal(fs.lstatSync(path.join(env.geminiConfigDir, 'rules', 'alpha.md')).isSymbolicLink(), true);
  assert.equal(fs.readFileSync(path.join(env.geminiConfigDir, 'rules', 'alpha.md'), 'utf8'), '# alpha\n');
  // User non-symlink file stays untouched.
  assert.equal(fs.lstatSync(path.join(env.geminiConfigDir, 'rules', 'beta.md')).isSymbolicLink(), false);
  assert.equal(fs.readFileSync(path.join(env.geminiConfigDir, 'rules', 'beta.md'), 'utf8'), '# user beta\n');
  // Junk files skipped.
  assert.equal(fs.existsSync(path.join(env.geminiConfigDir, 'rules', '._alpha.md')), false);
  assert.equal(fs.existsSync(path.join(env.geminiConfigDir, 'rules', 'notes.txt')), false);
  // Stale claude rule link removed, user's own symlink kept.
  assert.throws(() => fs.lstatSync(path.join(env.geminiConfigDir, 'rules', 'deleted.md')));
  assert.equal(fs.lstatSync(path.join(env.geminiConfigDir, 'rules', 'user-custom.md')).isSymbolicLink(), true);
});

test('skills: discovers top-level and synced/* skills, skips .trash and ._*, top-level wins deterministically', (t) => {
  const env = makeEnv();
  t.after(env.cleanup);

  const skillsRoot = path.join(env.claudeDir, 'skills');
  const writeSkill = (rel: string, content: string) => {
    const dir = path.join(skillsRoot, rel);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'SKILL.md'), content);
    return dir;
  };

  const topShared = writeSkill('shared', 'top shared');
  const syncedA = writeSkill(path.join('synced', 'bucket-a', 'docx'), 'docx from a');
  writeSkill(path.join('synced', 'bucket-b', 'docx'), 'docx from b');
  writeSkill(path.join('synced', 'bucket-a', 'shared'), 'synced shared');
  writeSkill(path.join('.trash', 'deleted-skill'), 'trashed');
  writeSkill('._hidden-skill', 'appledouble');
  fs.mkdirSync(path.join(skillsRoot, 'not-a-skill'), { recursive: true });

  const discovered = discoverClaudeSkills(skillsRoot);
  assert.deepEqual([...discovered.keys()].sort(), ['docx', 'shared']);
  assert.equal(discovered.get('shared'), topShared);
  assert.equal(discovered.get('docx'), syncedA);

  // Pre-populate a non-symlink user dir, a dangling symlink, and a stale symlink pointing to synced bucket-b.
  const destSkills = path.join(env.geminiConfigDir, 'skills');
  fs.mkdirSync(path.join(destSkills, 'user-owned'), { recursive: true });
  fs.writeFileSync(path.join(destSkills, 'user-owned', 'SKILL.md'), 'user own');
  fs.symlinkSync('/nonexistent/old-docx', path.join(destSkills, 'docx'));
  fs.symlinkSync(path.join(skillsRoot, 'synced', 'bucket-a', 'shared'), path.join(destSkills, 'shared'));

  // Also test a user-owned directory colliding with a Claude skill name is never overwritten.
  writeSkill('user-owned', 'claude version');

  syncGeminiSetup(env.paths);

  assert.equal(fs.readFileSync(path.join(destSkills, 'docx', 'SKILL.md'), 'utf8'), 'docx from a');
  assert.equal(fs.readFileSync(path.join(destSkills, 'shared', 'SKILL.md'), 'utf8'), 'top shared');
  assert.equal(fs.lstatSync(path.join(destSkills, 'user-owned')).isSymbolicLink(), false);
  assert.equal(fs.readFileSync(path.join(destSkills, 'user-owned', 'SKILL.md'), 'utf8'), 'user own');
  assert.equal(fs.existsSync(path.join(destSkills, 'deleted-skill')), false);
  assert.equal(fs.existsSync(path.join(destSkills, '._hidden-skill')), false);
  assert.equal(fs.existsSync(path.join(destSkills, 'not-a-skill')), false);
});

test('mcpOAuth token resolution prefers newest file and direct prefix over plugin prefix, ignoring empty stubs', () => {
  assert.equal(
    resolveMcpAccessToken('figma', [
      { logins: { 'plugin:figma:figma|111': { accessToken: '' }, 'plugin:figma:figma|222': { accessToken: 'plugin-tok' } }, savedAt: 10 },
      { logins: { 'figma|333': { accessToken: 'direct-tok' } }, savedAt: 10 },
    ]),
    'direct-tok',
  );
  assert.equal(
    resolveMcpAccessToken('figma', [
      { logins: { 'figma|1': { accessToken: 'older' } }, savedAt: 10 },
      { logins: { 'plugin:figma:figma|2': { accessToken: 'newer' } }, savedAt: 20 },
    ]),
    'newer',
  );
  assert.equal(
    resolveMcpAccessToken('sentry', [{ logins: { 'sentry|1': { accessToken: '' } }, savedAt: 10 }]),
    undefined,
  );
});

test('mcp: merges HTTP and stdio servers from default and named accounts without deleting Antigravity servers', (t) => {
  const env = makeEnv();
  t.after(env.cleanup);

  const workDir = path.join(env.accountsDir, 'work');
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(env.geminiConfigDir, { recursive: true });

  // 0-byte mcp_config.json like fresh Antigravity installs.
  const mcpConfig = path.join(env.geminiConfigDir, 'mcp_config.json');
  fs.writeFileSync(mcpConfig, '');

  fs.writeFileSync(
    env.paths.defaultClaudeJson,
    JSON.stringify({
      mcpServers: {
        figma: { type: 'http', url: 'https://mcp.figma.com/mcp', headers: { 'X-Bundle': '1' } },
        slack: { type: 'http', url: 'https://mcp.slack.com/mcp', oauth: { clientId: 'cid' } },
        preset: { type: 'http', url: 'https://preset.example/mcp', headers: { authorization: 'Bearer keep-me' } },
        sentry: { type: 'http', url: 'https://mcp.sentry.dev/mcp' },
      },
    }),
  );
  fs.writeFileSync(
    path.join(workDir, '.claude.json'),
    JSON.stringify({
      mcpServers: {
        localfs: { command: 'npx', args: ['-y', 'fs-mcp'], env: { ROOT: '/work' } },
      },
    }),
  );
  fs.writeFileSync(
    path.join(env.claudeDir, '.credentials.json'),
    JSON.stringify({
      mcpOAuth: {
        'figma|old': { accessToken: 'old-figma' },
        'plugin:slack:slack|1': { accessToken: 'slack-token' },
        'preset|1': { accessToken: 'override-attempt' },
        'sentry|1': { accessToken: '' },
      },
    }),
  );
  fs.writeFileSync(
    path.join(workDir, '.credentials.json'),
    JSON.stringify({
      mcpOAuth: {
        'figma|new': { accessToken: 'fresh-figma' },
      },
    }),
  );
  const later = new Date(Date.now() + 60_000);
  fs.utimesSync(path.join(workDir, '.credentials.json'), later, later);

  syncGeminiSetup(env.paths);

  assert.equal(fs.statSync(mcpConfig).mode & 0o777, 0o600);
  const out = env.readJson(mcpConfig) as { mcpServers: Record<string, Record<string, unknown>> };
  assert.deepEqual(out.mcpServers.figma, {
    url: 'https://mcp.figma.com/mcp',
    headers: { 'X-Bundle': '1', Authorization: 'Bearer fresh-figma' },
  });
  assert.deepEqual(out.mcpServers.slack, {
    url: 'https://mcp.slack.com/mcp',
    headers: { Authorization: 'Bearer slack-token' },
  });
  assert.deepEqual(out.mcpServers.preset, {
    url: 'https://preset.example/mcp',
    headers: { authorization: 'Bearer keep-me' },
  });
  assert.deepEqual(out.mcpServers.sentry, { url: 'https://mcp.sentry.dev/mcp' });
  assert.deepEqual(out.mcpServers.localfs, {
    command: 'npx',
    args: ['-y', 'fs-mcp'],
    env: { ROOT: '/work' },
  });

  // Add an Antigravity-only server and disable one synced server, then re-run.
  out.mcpServers['agy-only'] = { command: 'node', args: ['srv.js'] };
  out.mcpServers.sentry = { ...out.mcpServers.sentry, disabled: true };
  fs.writeFileSync(mcpConfig, JSON.stringify(out), { mode: 0o644 });

  const logs: string[] = [];
  syncGeminiSetup(env.paths, (m) => logs.push(m));
  assert.equal(fs.statSync(mcpConfig).mode & 0o777, 0o600, 'tightens permissions back to 0600');
  const after = env.readJson(mcpConfig) as { mcpServers: Record<string, Record<string, unknown>> };
  assert.deepEqual(after.mcpServers['agy-only'], { command: 'node', args: ['srv.js'] });
  assert.equal(after.mcpServers.sentry.disabled, true);

  // Second run with nothing changed produces no writes/logs.
  const idleLogs: string[] = [];
  syncGeminiSetup(env.paths, (m) => idleLogs.push(m));
  assert.deepEqual(idleLogs, []);
});

test('mcp: works without ~/.claude-accounts and never overwrites invalid non-empty mcp_config.json', (t) => {
  const env = makeEnv();
  t.after(env.cleanup);

  fs.mkdirSync(env.geminiConfigDir, { recursive: true });
  const mcpConfig = path.join(env.geminiConfigDir, 'mcp_config.json');
  fs.writeFileSync(mcpConfig, '{broken json');
  fs.writeFileSync(
    env.paths.defaultClaudeJson,
    JSON.stringify({ mcpServers: { docs: { type: 'http', url: 'https://docs.example/mcp' } } }),
  );

  const logs: string[] = [];
  syncGeminiSetup(env.paths, (m) => logs.push(m));
  assert.equal(fs.readFileSync(mcpConfig, 'utf8'), '{broken json');
  assert.ok(logs.some((l) => /invalid JSON/.test(l)));

  // Remove corrupt file; sync succeeds even with no ~/.claude-accounts directory.
  fs.unlinkSync(mcpConfig);
  syncGeminiSetup(env.paths);
  const parsed = env.readJson(mcpConfig) as { mcpServers: Record<string, unknown> };
  assert.deepEqual(parsed.mcpServers, { docs: { url: 'https://docs.example/mcp' } });
});
