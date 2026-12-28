// Deciding whether this process gets to be *the* daemon.
//
// The lock file (see lock.ts) is the atomic primitive, but the lock alone is not
// sufficient evidence that a daemon is usable. A daemon can hold the lock while
// its socket is gone: builds up to and including 0.7.32 unlink socketPath
// unconditionally on shutdown, so an older daemon exiting during an upgrade
// deletes its *successor's* socket. The successor then keeps the lock, listens
// on an unlinked inode nobody can reach, and every replacement exits "daemon
// already running" — a permanent wedge that only a manual kill clears. Observed
// in the wild, which is why this file exists.
//
// So: trust the lock, but verify the holder is actually answering.
import fs from 'node:fs';
import net from 'node:net';
import { PROTOCOL_VERSION } from '@claude-persist/shared';
import { acquireLock, holderIsIdentified, readLockHolder, type LockHolder } from './lock.js';

const DEFAULT_PROBE_MS = 2000;
const DEFAULT_GRACE_MS = 2000;
const DEFAULT_PATIENCE_MS = 5000;

/**
 * Is a daemon actually answering on this socket?
 *
 * Deliberately stronger than "does the socket file exist" and than "can I
 * connect": it sends `hello` and waits for a reply, so a listener that accepts
 * connections but never responds (a daemon wedged in synchronous work) also
 * reads as not serving. Anything less and we would defer to a process that can
 * never serve a request.
 */
export function socketServing(socketPath: string, timeoutMs = DEFAULT_PROBE_MS): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const socket = net.connect(socketPath);
    const finish = (serving: boolean): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      socket.destroy();
      resolve(serving);
    };
    timer = setTimeout(() => finish(false), timeoutMs);
    socket.once('connect', () => {
      socket.write(`${JSON.stringify({ id: 0, op: 'hello', protocolVersion: PROTOCOL_VERSION })}\n`);
    });
    socket.once('data', () => finish(true));
    socket.once('error', () => finish(false));
    socket.once('close', () => finish(false));
  });
}

export interface ClaimOptions {
  lockFile: string;
  socketPath: string;
  pid?: number;
  /** How long to let a displaced owner release the lock itself before forcing it. */
  graceMs?: number;
  probeMs?: number;
  /** How long a live holder that does not serve yet is given to start. */
  patienceMs?: number;
  log?: (message: string) => void;
}

/**
 * Become the daemon, or return false because a working one already exists.
 *
 * Takes the lock outright when it is free or stale. When it is held by a live
 * process, defers only if that process is genuinely serving; otherwise stops it,
 * clears the lock and takes over. That last path is what makes the wedge
 * self-clearing instead of needing a human with `kill`.
 */
export async function claimOwnership(opts: ClaimOptions): Promise<boolean> {
  const { lockFile, socketPath, pid = process.pid, graceMs = DEFAULT_GRACE_MS, probeMs } = opts;
  const log = opts.log ?? ((): void => undefined);

  let holder: LockHolder | null = null;
  let owner = 0;
  // A holder may be starting, or taking over from an older one: a moment without
  // a socket is not a dead daemon, and stopping it then would undo the update.
  // Several may start at once, so whoever holds the lock by now is given its time.
  for (let until = 0; ; await new Promise((r) => setTimeout(r, 250))) {
    if (acquireLock(lockFile, pid)) return true;
    holder = readLockHolder(lockFile);
    if (holder && holder.pid !== owner) {
      owner = holder.pid;
      until = Date.now() + (opts.patienceMs ?? DEFAULT_PATIENCE_MS);
    }
    if (await socketServing(socketPath, probeMs)) {
      log(`daemon already running (pid ${owner || 'unknown'}) and serving, exiting`);
      return false;
    }
    if (owner && Date.now() >= until) break;
  }

  log(`lock held by pid ${owner || 'unknown'} but nothing is serving ${socketPath} — taking over`);
  // Signal only a holder we can prove is the process that wrote this lock.
  //
  // The pid alone used to be enough, and that is what made this dangerous: the
  // lock file outlives its container, pids are reissued from the bottom on
  // every restart, and so the number regularly belongs to some unrelated
  // process in the new namespace -- an extension host, a language server. This
  // path then SIGTERMed it. Where identity cannot be established the lock is
  // simply cleared, which loses nothing: a genuinely wedged old daemon notices
  // the socket is no longer its own and stands down by itself.
  if (holderIsIdentified(holder) && owner !== pid) {
    try {
      process.kill(owner, 'SIGTERM');
    } catch {
      // already gone, or not ours to signal — the lock steal below still applies
    }
    // Prefer letting it release the lock itself: its own shutdown also closes
    // SDK queries, so stealing the lock out from under it would orphan them.
    const deadline = Date.now() + graceMs;
    while (Date.now() < deadline && readLockHolder(lockFile)?.pid === owner) {
      await new Promise((r) => setTimeout(r, 100));
    }
  } else if (owner) {
    log(`pid ${owner} is not the process that took this lock — not signalling it`);
  }
  if (readLockHolder(lockFile)?.pid === owner) {
    log(`pid ${owner} did not release the lock in time — clearing it`);
    try {
      fs.unlinkSync(lockFile);
    } catch {
      // someone else cleared it first
    }
  }
  return acquireLock(lockFile, pid);
}
