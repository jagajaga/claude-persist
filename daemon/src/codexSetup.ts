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
 * - Threads are shared across accounts, so a chat moved to another account
 *   carries on its thread: each named home's sessions/, archived_sessions/
 *   and thread-writer-locks/ are links to the default home's, and every
 *   app-server keeps its sqlite state (the thread index) in the default home
 *   through CODEX_SQLITE_HOME. That env var, not links to the db files:
 *   Codex versions their names (state_5.sqlite) and opens their -wal/-shm
 *   beside the path it is given. Several app-servers on one sqlite db is what
 *   Codex already does for chats on one account (WAL mode, a writer lock per
 *   thread). auth.json stays each home's own.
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

/** The default home: where every account's threads and their index live. */
export function codexSharedHome(home = os.homedir()): string {
  return path.join(home, '.codex');
}

/** What a named home shares with the default one, so its threads are the default's. */
export const CODEX_SHARED_THREAD_DIRS = ['sessions', 'archived_sessions', 'thread-writer-locks'] as const;

/** Move what `from` holds into `to`, keeping anything `to` already has; `from` is removed when emptied. */
function mergeInto(from: string, to: string): void {
  fs.mkdirSync(to, { recursive: true });
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    const src = path.join(from, entry.name);
    const dest = path.join(to, entry.name);
    if (entry.isDirectory() && !entry.isSymbolicLink()) mergeInto(src, dest);
    else if (!fs.existsSync(dest)) fs.renameSync(src, dest);
  }
  try {
    fs.rmdirSync(from);
  } catch {
    // something was left behind (a name taken in `to`): kept where it was
  }
}

/**
 * Point each named home's thread storage at the default home's. Threads a
 * home already wrote are moved over first; auth.json and the rest are left.
 * A home whose own folder cannot be emptied keeps it, and is logged.
 */
export function shareCodexThreads(defaultHome: string, homes: string[], log: (m: string) => void = () => {}): void {
  for (const home of homes) {
    if (path.resolve(home) === path.resolve(defaultHome)) continue;
    const name = path.basename(home);
    for (const dir of CODEX_SHARED_THREAD_DIRS) {
      const shared = path.join(defaultHome, dir);
      const own = path.join(home, dir);
      try {
        fs.mkdirSync(shared, { recursive: true });
        const st = fs.lstatSync(own, { throwIfNoEntry: false });
        if (st && !st.isSymbolicLink() && st.isDirectory()) mergeInto(own, shared);
      } catch (err) {
        log(`codex(${name}): could not share ${dir}: ${err instanceof Error ? err.message : String(err)}`);
        continue;
      }
      if (fs.existsSync(own) && !fs.lstatSync(own).isSymbolicLink()) {
        log(`codex(${name}): kept its own ${dir}; its threads are not shared`);
        continue;
      }
      ensureSymlink(shared, own, log, `codex(${name}): shared ${dir} with ${path.basename(defaultHome)}`);
    }
  }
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
