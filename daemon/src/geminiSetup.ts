/**
 * Share Claude's global setup (CLAUDE.md, rules, skills, user-scope MCP servers
 * and their OAuth access tokens) with Google's Antigravity CLI (~/.gemini/config).
 *
 * Antigravity keeps its own rules (GEMINI.md, rules/*.md), skills (skills/*),
 * and MCP servers (mcp_config.json) under ~/.gemini/config/. User-created
 * files, directories, and Antigravity-only MCP servers stay untouched.
 */
import fs from 'node:fs';
import path from 'node:path';
import { isObj, listAccountDirs, readJson, unionByKey, writeIfChanged } from './sharedSetup.js';

type Json = Record<string, unknown>;

export interface GeminiSetupPaths {
  /** ~/.claude */
  claudeDir: string;
  /** The default account's .claude.json (~/.claude.json). */
  defaultClaudeJson: string;
  /** ~/.claude-accounts */
  accountsDir: string;
  /** ~/.gemini/config */
  geminiConfigDir: string;
}

const AUTH_HEADER = /^(authorization|x-api-key|api-key|x-auth-token|cookie)$/i;

function isIgnoredEntry(name: string): boolean {
  return name === '.trash' || name.startsWith('._');
}

function isFile(filePath: string): boolean {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function isDir(dirPath: string): boolean {
  try {
    return fs.statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Symlink `source` -> `dest`, repairing broken symlinks and updating stale
 * symlinks while leaving any non-symlink user file or directory alone.
 */
export function ensureSymlink(source: string, dest: string, log: (m: string) => void, note: string): boolean {
  let current: fs.Stats | null = null;
  try {
    current = fs.lstatSync(dest);
  } catch {
    // absent
  }
  if (current) {
    if (!current.isSymbolicLink()) return false;
    try {
      if (fs.realpathSync(dest) === fs.realpathSync(source)) return false;
    } catch {
      // broken symlink — replace below
    }
    try {
      fs.unlinkSync(dest);
    } catch {
      return false;
    }
  }
  try {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.symlinkSync(source, dest);
    log(note);
    return true;
  } catch {
    return false;
  }
}

/** Remove broken symlinks inside `dir` that used to point into `claudeDir`. */
export function pruneDanglingLinks(dir: string, claudeDir: string): void {
  let entries: string[];
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return;
  }
  const claudeRoot = path.resolve(claudeDir) + path.sep;
  for (const name of entries) {
    const full = path.join(dir, name);
    try {
      const stat = fs.lstatSync(full);
      if (!stat.isSymbolicLink() || fs.existsSync(full)) continue;
      const target = path.resolve(dir, fs.readlinkSync(full));
      if (target.startsWith(claudeRoot)) fs.unlinkSync(full);
    } catch {
      // ignore races or unreadable links
    }
  }
}

/**
 * Discover every skill directory containing `SKILL.md` under `skillsDir`.
 * Breadth-first sorted traversal makes collisions deterministic and ensures
 * top-level skills always win over nested `synced/*` skill buckets.
 */
export function discoverClaudeSkills(skillsDir: string): Map<string, string> {
  const found = new Map<string, string>();
  if (!isDir(skillsDir)) return found;
  const visited = new Set<string>();
  const queue: Array<{ dir: string; isRoot: boolean }> = [{ dir: skillsDir, isRoot: true }];

  while (queue.length > 0) {
    const current = queue.shift()!;
    let real: string;
    try {
      real = fs.realpathSync(current.dir);
    } catch {
      continue;
    }
    if (visited.has(real)) continue;
    visited.add(real);

    if (!current.isRoot && isFile(path.join(current.dir, 'SKILL.md'))) {
      const name = path.basename(current.dir);
      if (!found.has(name)) found.set(name, current.dir);
      continue;
    }

    let entries: string[];
    try {
      entries = fs.readdirSync(current.dir).sort();
    } catch {
      continue;
    }
    for (const name of entries) {
      if (isIgnoredEntry(name)) continue;
      const child = path.join(current.dir, name);
      if (isDir(child)) queue.push({ dir: child, isRoot: false });
    }
  }
  return found;
}

function syncRules(claudeDir: string, geminiConfigDir: string, log: (m: string) => void): void {
  const claudeMd = path.join(claudeDir, 'CLAUDE.md');
  if (isFile(claudeMd)) {
    ensureSymlink(claudeMd, path.join(geminiConfigDir, 'GEMINI.md'), log, 'gemini: linked CLAUDE.md -> GEMINI.md');
  }

  const rulesSrc = path.join(claudeDir, 'rules');
  const rulesDest = path.join(geminiConfigDir, 'rules');
  let entries: string[] = [];
  try {
    entries = fs.readdirSync(rulesSrc).sort();
  } catch {
    // no rules dir
  }
  for (const name of entries) {
    if (isIgnoredEntry(name) || !name.endsWith('.md')) continue;
    const src = path.join(rulesSrc, name);
    if (!isFile(src)) continue;
    ensureSymlink(src, path.join(rulesDest, name), log, `gemini: linked rule ${name}`);
  }
  pruneDanglingLinks(rulesDest, claudeDir);
}

function syncSkills(claudeDir: string, geminiConfigDir: string, log: (m: string) => void): void {
  const skillsDest = path.join(geminiConfigDir, 'skills');
  const discovered = discoverClaudeSkills(path.join(claudeDir, 'skills'));
  for (const [name, src] of [...discovered.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    ensureSymlink(src, path.join(skillsDest, name), log, `gemini: linked skill ${name}`);
  }
  pruneDanglingLinks(skillsDest, claudeDir);
}

export interface McpCredentialSource {
  logins: Json | undefined;
  savedAt: number;
}

/**
 * Pick the newest non-empty `mcpOAuth` access token for `serverName`.
 * Matches `<serverName>|...` directly first, then `plugin:<serverName>:<serverName>|...`.
 */
export function resolveMcpAccessToken(serverName: string, sources: McpCredentialSource[]): string | undefined {
  let best: { token: string; savedAt: number; direct: boolean; expiresAt: number } | undefined;
  const pluginPrefix = `plugin:${serverName}:${serverName}`;

  for (const { logins, savedAt } of sources) {
    if (!isObj(logins)) continue;
    for (const [key, value] of Object.entries(logins)) {
      if (!isObj(value) || typeof value.accessToken !== 'string' || !value.accessToken) continue;
      const prefix = key.split('|')[0];
      const direct = prefix === serverName;
      if (!direct && prefix !== pluginPrefix) continue;
      const expiresAt = typeof value.expiresAt === 'number' && Number.isFinite(value.expiresAt) ? value.expiresAt : 0;
      const better =
        !best ||
        savedAt > best.savedAt ||
        (savedAt === best.savedAt &&
          ((direct && !best.direct) || (direct === best.direct && expiresAt > best.expiresAt)));
      if (better) best = { token: value.accessToken, savedAt, direct, expiresAt };
    }
  }
  return best?.token;
}

function hasAuthHeaders(servers: Json): boolean {
  for (const entry of Object.values(servers)) {
    if (!isObj(entry) || !isObj(entry.headers)) continue;
    if (Object.keys(entry.headers).some((k) => AUTH_HEADER.test(k))) return true;
  }
  return false;
}

export function convertClaudeMcpServer(
  name: string,
  raw: unknown,
  credSources: McpCredentialSource[],
  existing: unknown,
): Json | null {
  if (!isObj(raw)) return null;
  let out: Json;
  if (typeof raw.command === 'string' && raw.command.length > 0) {
    out = {
      command: raw.command,
      ...(Array.isArray(raw.args) ? { args: raw.args } : {}),
      ...(isObj(raw.env) ? { env: raw.env } : {}),
    };
  } else if (typeof raw.url === 'string' && raw.url.length > 0) {
    const headers: Record<string, string> = {};
    if (isObj(raw.headers)) {
      for (const [k, v] of Object.entries(raw.headers)) {
        if (typeof v === 'string') headers[k] = v;
      }
    }
    const hasAuth = Object.keys(headers).some((k) => k.toLowerCase() === 'authorization');
    if (!hasAuth) {
      const token = resolveMcpAccessToken(name, credSources);
      if (token) headers.Authorization = `Bearer ${token}`;
    }
    out = {
      url: raw.url,
      ...(Object.keys(headers).length > 0 ? { headers } : {}),
    };
  } else {
    return null;
  }
  if (isObj(existing) && typeof existing.disabled === 'boolean') {
    out.disabled = existing.disabled;
  }
  return out;
}

function readMcpConfig(file: string): { valid: boolean; empty: boolean; data: Json | null } {
  let raw: string;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { valid: true, empty: true, data: null };
    return { valid: false, empty: false, data: null };
  }
  if (!raw.trim()) return { valid: true, empty: true, data: null };
  try {
    const parsed: unknown = JSON.parse(raw);
    return isObj(parsed) ? { valid: true, empty: false, data: parsed } : { valid: false, empty: false, data: null };
  } catch {
    return { valid: false, empty: false, data: null };
  }
}

/**
 * Claude's user-scope MCP servers (from every account's .claude.json) and the
 * MCP sign-ins they may borrow (from every account's .credentials.json).
 */
export function claudeUserMcpServers(p: Pick<GeminiSetupPaths, 'claudeDir' | 'defaultClaudeJson' | 'accountsDir'>): {
  servers: Json;
  credSources: McpCredentialSource[];
} {
  const accountDirs = listAccountDirs(p.accountsDir);
  const configFiles = [p.defaultClaudeJson, ...accountDirs.map((d) => path.join(d, '.claude.json'))];
  const servers = unionByKey(configFiles.map((f) => readJson(f)?.mcpServers as Json | undefined));
  const credSources: McpCredentialSource[] = [p.claudeDir, ...accountDirs].map((dir) => {
    const file = path.join(dir, '.credentials.json');
    let savedAt = 0;
    try {
      savedAt = fs.statSync(file).mtimeMs;
    } catch {
      // absent
    }
    return { logins: readJson(file)?.mcpOAuth as Json | undefined, savedAt };
  });
  return { servers, credSources };
}

function syncMcpServers(p: GeminiSetupPaths, log: (m: string) => void): void {
  const { servers: claudeServers, credSources } = claudeUserMcpServers(p);
  if (Object.keys(claudeServers).length === 0) return;

  const mcpConfigPath = path.join(p.geminiConfigDir, 'mcp_config.json');
  const existing = readMcpConfig(mcpConfigPath);
  if (!existing.valid) {
    log(`gemini: skipped merging MCP servers (existing ${mcpConfigPath} is unreadable or invalid JSON)`);
    return;
  }

  const beforeServers = isObj(existing.data?.mcpServers) ? existing.data.mcpServers : {};
  const mergedServers: Json = { ...beforeServers };
  for (const [name, raw] of Object.entries(claudeServers)) {
    const converted = convertClaudeMcpServer(name, raw, credSources, beforeServers[name]);
    if (converted) mergedServers[name] = converted;
  }

  const after: Json = {
    ...(existing.data ?? {}),
    mcpServers: mergedServers,
  };
  const sensitive = hasAuthHeaders(mergedServers);
  const mode = sensitive ? 0o600 : undefined;
  fs.mkdirSync(p.geminiConfigDir, { recursive: true });
  const changed = writeIfChanged(mcpConfigPath, existing.empty ? null : existing.data, after, mode);
  if (changed) {
    log(`gemini: synced ${Object.keys(claudeServers).length} Claude MCP server(s) into mcp_config.json`);
  } else if (sensitive) {
    try {
      if ((fs.statSync(mcpConfigPath).mode & 0o777) !== 0o600) fs.chmodSync(mcpConfigPath, 0o600);
    } catch {
      // ignore chmod errors
    }
  }
}

/** Sync Claude's global CLAUDE.md, rules, skills, and user-scope MCP servers into Antigravity. */
export function syncGeminiSetup(p: GeminiSetupPaths, log: (m: string) => void = () => {}): void {
  syncRules(p.claudeDir, p.geminiConfigDir, log);
  syncSkills(p.claudeDir, p.geminiConfigDir, log);
  syncMcpServers(p, log);
}
