/**
 * Share Claude's global setup with OpenAI's Codex, as geminiSetup.ts does for
 * Antigravity.
 *
 * - CLAUDE.md becomes the Codex home's AGENTS.md (Codex's global instructions)
 *   and Claude's skills its skills/, both as symlinks, in every Codex home
 *   (~/.codex and each ~/.codex-accounts/<name>). A real file or directory
 *   the person made there is never touched.
 * - Claude's user-scope MCP servers (the hands server among them, when the
 *   owner has added it) and the chat's task board are not written into
 *   Codex's config.toml: they are handed to each thread as `config`
 *   overrides when it starts, so a sign-in token never lands in another file.
 * - A project's CLAUDE.md is read as Codex reads AGENTS.md
 *   (`project_doc_fallback_filenames`).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { claudeUserMcpServers, convertClaudeMcpServer, discoverClaudeSkills, ensureSymlink, pruneDanglingLinks } from './geminiSetup.js';
import { listAccountDirs } from './sharedSetup.js';
import { BOARD_SERVER } from './boardMcp.js';

type Json = Record<string, unknown>;

export interface CodexSetupPaths {
  /** ~/.claude */
  claudeDir: string;
  /** The Codex homes to keep in step: ~/.codex and every named one. */
  codexHomes: string[];
}

/** ~/.codex and every home under ~/.codex-accounts, existing or not (the default is made on first use). */
export function codexHomes(home = os.homedir()): string[] {
  return [path.join(home, '.codex'), ...listAccountDirs(path.join(home, '.codex-accounts'))];
}

function isFile(p: string): boolean {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

/** Link CLAUDE.md and Claude's skills into each Codex home. */
export function syncCodexSetup(p: CodexSetupPaths, log: (m: string) => void = () => {}): void {
  const claudeMd = path.join(p.claudeDir, 'CLAUDE.md');
  const skills = [...discoverClaudeSkills(path.join(p.claudeDir, 'skills')).entries()].sort(([a], [b]) => a.localeCompare(b));
  for (const home of p.codexHomes) {
    const name = path.basename(home);
    if (isFile(claudeMd)) ensureSymlink(claudeMd, path.join(home, 'AGENTS.md'), log, `codex(${name}): linked CLAUDE.md -> AGENTS.md`);
    const skillsDest = path.join(home, 'skills');
    for (const [skill, src] of skills) {
      ensureSymlink(src, path.join(skillsDest, skill), log, `codex(${name}): linked skill ${skill}`);
    }
    pruneDanglingLinks(skillsDest, p.claudeDir);
  }
}

/** A server converted for Antigravity (`headers`) in Codex's own words (`http_headers`). */
function asCodexServer(converted: Json): Json {
  const { headers, disabled, ...rest } = converted;
  return {
    ...rest,
    ...(headers && typeof headers === 'object' && Object.keys(headers).length ? { http_headers: headers } : {}),
    ...(disabled === true ? { enabled: false } : {}),
  };
}

/**
 * The MCP servers a Codex thread gets, as `config.mcp_servers`: Claude's
 * user-scope servers with their borrowed sign-ins, and this chat's task board.
 */
export function codexMcpServers(
  p: { claudeDir: string; defaultClaudeJson: string; accountsDir: string },
  boardMcpUrl?: string,
): Json {
  const out: Json = {};
  let servers: Json = {};
  let credSources: ReturnType<typeof claudeUserMcpServers>['credSources'] = [];
  try {
    ({ servers, credSources } = claudeUserMcpServers(p));
  } catch {
    // unreadable config: the chat still gets its board
  }
  for (const [name, raw] of Object.entries(servers)) {
    // Codex keys config by name; a dotted or spaced name would split the TOML path.
    if (!/^[A-Za-z0-9_-]+$/.test(name)) continue;
    const converted = convertClaudeMcpServer(name, raw, credSources, undefined);
    if (converted) out[name] = asCodexServer(converted);
  }
  if (boardMcpUrl) out[BOARD_SERVER] = { url: boardMcpUrl };
  return out;
}

/** The `config` overrides every Codex thread of a chat starts with. */
export function codexThreadConfig(mcpServers: Json): Json {
  return {
    project_doc_fallback_filenames: ['CLAUDE.md'],
    ...(Object.keys(mcpServers).length ? { mcp_servers: mcpServers } : {}),
  };
}
