// Where OpenAI's Codex CLI is on this server, and how to start its app-server
// (JSON-RPC over stdio) for one Codex account.
//
// An account is a CODEX_HOME: the default ~/.codex, or a named one under
// ~/.codex-accounts/<name>. Its login, sessions (rollouts) and config all live
// there, so a chat resumed under a different home will not find its thread.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AcpCommand } from './acp.js';

/** `codex app-server`, ready to spawn: the binary, its arguments and the environment that picks the account. */
export interface CodexCommand extends AcpCommand {
  env?: Record<string, string>;
}

function isExec(p: string): boolean {
  try {
    fs.accessSync(p, fs.constants.X_OK);
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

/** Where the server installs Codex when it is not on PATH. */
export function codexInstallDir(home = os.homedir()): string {
  return path.join(home, '.claude-persist', 'codex');
}

/**
 * The codex binary: the first `codex` on PATH, else the one the server
 * installed under ~/.claude-persist/codex. Null when neither is there.
 */
export function codexBinary(env: NodeJS.ProcessEnv = process.env, home = os.homedir()): string | null {
  for (const dir of (env.PATH ?? '').split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, process.platform === 'win32' ? 'codex.cmd' : 'codex');
    if (isExec(candidate)) return candidate;
  }
  const installed = path.join(codexInstallDir(home), 'node_modules', '.bin', process.platform === 'win32' ? 'codex.cmd' : 'codex');
  return isExec(installed) ? installed : null;
}

/**
 * `codex app-server` for the account whose home is `codexHome` (null: the
 * default ~/.codex, left to Codex to find); null when Codex is not installed.
 */
export function codexAppServerCommand(codexHome: string | null = null, bin: string | null = codexBinary()): CodexCommand | null {
  if (!bin) return null;
  return { cmd: bin, args: ['app-server'], ...(codexHome ? { env: { CODEX_HOME: codexHome } } : {}) };
}
