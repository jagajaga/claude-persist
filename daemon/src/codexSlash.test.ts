// Claude Code's `/name args` on a Codex chat: a skill or a custom command, by name.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { codexSlash, expandCommand } from './codexSlash.js';

test('a custom command is expanded as Claude Code expands it; a skill goes as a skill', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-slash-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const claudeDir = path.join(root, '.claude');
  const cwd = path.join(root, 'proj');
  fs.mkdirSync(path.join(claudeDir, 'commands', 'git'), { recursive: true });
  fs.mkdirSync(path.join(claudeDir, 'skills', 'review'), { recursive: true });
  fs.mkdirSync(path.join(cwd, '.claude', 'commands'), { recursive: true });
  fs.writeFileSync(path.join(claudeDir, 'commands', 'fix.md'), '---\ndescription: fix\n---\nFix issue $ARGUMENTS now.');
  fs.writeFileSync(path.join(claudeDir, 'commands', 'git', 'pr.md'), 'Open a PR titled $1 on $2.');
  fs.writeFileSync(path.join(cwd, '.claude', 'commands', 'fix.md'), 'Project fix: $ARGUMENTS');
  fs.writeFileSync(path.join(claudeDir, 'skills', 'review', 'SKILL.md'), '# review');
  // The project's command wins over the person's, as in Claude Code.
  assert.deepEqual(codexSlash('/fix 42', claudeDir, cwd), { text: 'Project fix: 42' });
  assert.deepEqual(codexSlash('/fix 42', claudeDir, root), { text: 'Fix issue 42 now.' });
  assert.deepEqual(codexSlash('/git:pr Hello main', claudeDir, root), { text: 'Open a PR titled Hello on main.' });
  assert.deepEqual(codexSlash('/review the parser', claudeDir, root), {
    text: '$review the parser',
    skill: { name: 'review', path: path.join(claudeDir, 'skills', 'review', 'SKILL.md') },
  });
  assert.equal(codexSlash('/unknown x', claudeDir, root), null);
  assert.equal(codexSlash('not a command', claudeDir, root), null);
  // Never out of the commands folder.
  assert.equal(codexSlash('/x:..:..:etc', claudeDir, root), null);
});

test('a command that never names its arguments still gets them', () => {
  assert.equal(expandCommand('Summarise the diff.', 'briefly'), 'Summarise the diff.\n\nbriefly');
  assert.equal(expandCommand('Summarise the diff.', ''), 'Summarise the diff.');
});
