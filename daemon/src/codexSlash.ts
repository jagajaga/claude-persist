// Claude Code's `/name args` on a Codex chat.
//
// Codex's app-server has no slash commands: a message is a message. A Claude
// chat runs the person's skills (~/.claude/skills/<name>) and custom commands
// (~/.claude/commands/<name>.md, and the project's .claude/commands) by name,
// so a Codex chat does the same here: a skill is handed to Codex as a skill
// input (its skills/ holds the same skills, linked), and a command is expanded
// into its prompt as Claude Code expands it ($ARGUMENTS, $1, $2...).
// /clear, /new, /compact and /mcp are the session's own and never reach here.
import fs from 'node:fs';
import path from 'node:path';
import { discoverClaudeSkills } from './geminiSetup.js';

export interface CodexSlash {
  /** What the message says once the command is read. */
  text: string;
  /** A skill to run: Codex's `skill` input. */
  skill?: { name: string; path: string };
}

const SLASH = /^\/([A-Za-z0-9][A-Za-z0-9_.:-]*)(?:\s+([\s\S]*))?$/;

function readFile(p: string): string | null {
  try {
    return fs.statSync(p).isFile() ? fs.readFileSync(p, 'utf8') : null;
  } catch {
    return null;
  }
}

/** A custom command's prompt with its arguments put in, as Claude Code does. */
export function expandCommand(body: string, args: string): string {
  const text = body.replace(/^---\n[\s\S]*?\n---\n?/, '').trim();
  const words = args.trim() ? args.trim().split(/\s+/) : [];
  let used = false;
  const out = text
    .replace(/\$ARGUMENTS/g, () => {
      used = true;
      return args.trim();
    })
    .replace(/\$(\d+)/g, (_, n: string) => {
      used = true;
      return words[Number(n) - 1] ?? '';
    });
  // A command that never mentions its arguments still gets them, after it.
  return !used && args.trim() ? `${out}\n\n${args.trim()}` : out;
}

/**
 * What `/name args` means on Codex: a skill, a custom command, or null when it
 * is neither (it goes as written, as Claude Code passes on what it does not know).
 */
export function codexSlash(message: string, claudeDir: string, cwd: string): CodexSlash | null {
  const m = SLASH.exec(message.trim());
  if (!m) return null;
  const [, name, rest = ''] = m;
  // A command's namespace is its folder: /frontend:test is commands/frontend/test.md.
  const parts = name.split(':');
  if (parts.some((p) => !p || p.startsWith('.'))) return null;
  const rel = `${parts.join(path.sep)}.md`;
  for (const dir of [path.join(cwd, '.claude', 'commands'), path.join(claudeDir, 'commands')]) {
    const body = readFile(path.join(dir, rel));
    if (body !== null) return { text: expandCommand(body, rest) };
  }
  const skill = discoverClaudeSkills(path.join(cwd, '.claude', 'skills')).get(name) ?? discoverClaudeSkills(path.join(claudeDir, 'skills')).get(name);
  if (skill) {
    return { text: rest.trim() ? `$${name} ${rest.trim()}` : `$${name}`, skill: { name, path: path.join(skill, 'SKILL.md') } };
  }
  return null;
}
