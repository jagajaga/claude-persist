/**
 * Share Claude's global setup with OpenAI's Codex, as geminiSetup.ts does for
 * Antigravity.
 *
 * - CLAUDE.md becomes the Codex home's AGENTS.md (Codex's global instructions)
 *   and Claude's skills its skills/, both as symlinks, in every Codex home
 *   (~/.codex and each ~/.codex-accounts/<name>). Claude also reads every
 *   ~/.claude/rules/*.md as instructions, and Codex reads only AGENTS.md, so
 *   with rules there AGENTS.md is written instead: CLAUDE.md, then each rule,
 *   marked as made here and rewritten as they change. A real file or
 *   directory the person made there is never touched.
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

/** The first line of an AGENTS.md made here: one that starts otherwise is the person's own. */
export const GENERATED_AGENTS_MD = '<!-- Written by Claude Persist from ~/.claude/CLAUDE.md and ~/.claude/rules. Edit those, not this file. -->';

/** Claude's rules, ~/.claude/rules/**\/*.md, by their path under rules/, in order. */
export function claudeRules(claudeDir: string): Array<{ name: string; text: string }> {
  const root = path.join(claudeDir, 'rules');
  const out: Array<{ name: string; text: string }> = [];
  const walk = (dir: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (e.name.startsWith('.') || e.name.startsWith('._')) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory() || (e.isSymbolicLink() && fs.statSync(full, { throwIfNoEntry: false })?.isDirectory())) walk(full);
      else if (e.name.endsWith('.md') && isFile(full)) {
        try {
          out.push({ name: path.relative(root, full), text: fs.readFileSync(full, 'utf8') });
        } catch {
          // unreadable: left out
        }
      }
    }
  };
  walk(root);
  return out;
}

/**
 * A rule as Codex is told it. Claude loads a rule with a `paths:` list only
 * while it works on matching files; Codex cannot, so the rule says so itself.
 */
function ruleText(rule: { name: string; text: string }): string {
  const front = /^---\n([\s\S]*?)\n---\n?/.exec(rule.text);
  const body = (front ? rule.text.slice(front[0].length) : rule.text).trim();
  const paths = front ? /^paths:\s*(.*(?:\n\s+-.*)*)/m.exec(front[1])?.[1] : undefined;
  const globs = paths
    ?.split('\n')
    .map((l) => l.replace(/^\s*-\s*/, '').replace(/^\[|\]$/g, '').trim())
    .join(', ')
    .split(/\s*,\s*/)
    .map((g) => g.replace(/^["']|["']$/g, ''))
    .filter(Boolean);
  const scope = globs?.length ? `Applies only when working on files matching: ${globs.join(', ')}\n\n` : '';
  return `<!-- rule: ${rule.name} -->\n${scope}${body}`;
}

/** What AGENTS.md says with rules present: CLAUDE.md, then every rule. */
export function codexAgentsMd(claudeMd: string | null, rules: Array<{ name: string; text: string }>): string {
  return [GENERATED_AGENTS_MD, ...(claudeMd?.trim() ? [claudeMd.trim()] : []), ...rules.map(ruleText)].join('\n\n') + '\n';
}

function readText(p: string): string | null {
  try {
    return fs.readFileSync(p, 'utf8');
  } catch {
    return null;
  }
}

/**
 * A home's AGENTS.md: a link to CLAUDE.md when there are no rules (it follows
 * every edit), else a file with both, rewritten when either changes. Only a
 * link or a file made here is replaced.
 */
function syncAgentsMd(home: string, claudeMd: string, rules: Array<{ name: string; text: string }>, log: (m: string) => void): void {
  const dest = path.join(home, 'AGENTS.md');
  const name = path.basename(home);
  const st = fs.lstatSync(dest, { throwIfNoEntry: false });
  const ours = !st || st.isSymbolicLink() || (st.isFile() && (readText(dest) ?? '').startsWith(GENERATED_AGENTS_MD));
  if (!ours) return;
  if (!rules.length) {
    if (!isFile(claudeMd)) return;
    if (st?.isFile()) fs.rmSync(dest, { force: true });
    ensureSymlink(claudeMd, dest, log, `codex(${name}): linked CLAUDE.md -> AGENTS.md`);
    return;
  }
  const text = codexAgentsMd(readText(claudeMd), rules);
  if (st?.isFile() && readText(dest) === text) return;
  try {
    fs.mkdirSync(home, { recursive: true });
    if (st?.isSymbolicLink()) fs.unlinkSync(dest);
    const tmp = `${dest}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, text);
    fs.renameSync(tmp, dest);
    log(`codex(${name}): wrote AGENTS.md from CLAUDE.md and ${rules.length} rule${rules.length === 1 ? '' : 's'}`);
  } catch (err) {
    log(`codex(${name}): could not write AGENTS.md: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** Link CLAUDE.md (with Claude's rules) and Claude's skills into each Codex home. */
export function syncCodexSetup(p: CodexSetupPaths, log: (m: string) => void = () => {}): void {
  const claudeMd = path.join(p.claudeDir, 'CLAUDE.md');
  const rules = claudeRules(p.claudeDir);
  const skills = [...discoverClaudeSkills(path.join(p.claudeDir, 'skills')).entries()].sort(([a], [b]) => a.localeCompare(b));
  for (const home of p.codexHomes) {
    const name = path.basename(home);
    syncAgentsMd(home, claudeMd, rules, log);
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
