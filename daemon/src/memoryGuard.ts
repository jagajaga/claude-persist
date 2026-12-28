// Stopping a chat's command before it stops the machine.
//
// rescue.ts keeps the kernel from killing the way in. That is no help when
// nothing is killed: on 28 December a chat ran a dozen heavy scripts at once,
// memory and swap filled up, and for twenty minutes everything here waited for
// the disk. The kernel saw no reason to step in, and nobody could connect to
// do it. So the largest command a chat has started is ended while there is
// still room, and only such commands: never a chat's own engine, this daemon,
// the editor, or what the owner runs in a terminal.
import fs from 'node:fs';

const GB = 1024 ** 3;

export interface Memory {
  /** What this container's processes hold, and may hold. Null outside one. */
  used: number | null;
  limit: number | null;
  /** What the whole machine can still give. */
  available: number;
  total: number;
}

export interface Command {
  pid: number;
  rss: number;
  /** Started by a chat: it carries the mark every engine is started with, and passes on. */
  ofChat: boolean;
  /** An engine, or part of this server. */
  engine: boolean;
  /** For the log. */
  name: string;
}

/** Nothing smaller is worth ending: it would not help. */
export const MIN_VICTIM = 0.5 * GB;

/** Why something has to go now, or null. */
export function tooFull(m: Memory): string | null {
  const gb = (n: number): string => `${(n / GB).toFixed(1)} GB`;
  if (m.used !== null && m.limit !== null && m.used > m.limit * 0.75) return `${gb(m.used)} of ${gb(m.limit)} in use here`;
  if (m.available < Math.min(3 * GB, m.total * 0.1)) return `${gb(m.available)} left on the machine`;
  return null;
}

export function largestCommand(all: Command[]): Command | null {
  const fit = all.filter((c) => c.ofChat && !c.engine && c.rss >= MIN_VICTIM);
  return fit.sort((a, b) => b.rss - a.rss)[0] ?? null;
}

const read = (file: string): string => {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return '';
  }
};

export function readMemory(root = ''): Memory {
  const info = (key: string): number => Number(new RegExp(`^${key}:\\s+(\\d+) kB`, 'm').exec(read(`${root}/proc/meminfo`))?.[1] ?? 0) * 1024;
  const cg = `${root}/sys/fs/cgroup`;
  // Files kept in memory do not count: those are given back when asked.
  const anon = /^anon (\d+)/m.exec(read(`${cg}/memory.stat`))?.[1];
  const limits = ['memory.high', 'memory.max'].map((f) => Number(read(`${cg}/${f}`).trim() || NaN)).filter((n) => Number.isFinite(n) && n > 0);
  return { used: anon && limits.length ? Number(anon) : null, limit: limits.length ? Math.min(...limits) : null, available: info('MemAvailable'), total: info('MemTotal') };
}

const ENGINE = /claude-agent-sdk|\/claude(?:\0|$)|(?:^|\/)codex(?:\0|$)|codex-app-server|(?:^|\/)agy(?:\0|$)|\/daemon\/dist\/|\/code-server\//;
const PAGE = 4096;

export function readCommands(self = process.pid): Command[] {
  const out: Command[] = [];
  for (const name of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    const rss = Number(read(`/proc/${pid}/statm`).split(' ')[1] ?? 0) * PAGE;
    if (rss < MIN_VICTIM) continue; // the rest is not looked at: this runs twice a second
    const cmd = read(`/proc/${pid}/cmdline`);
    const env = `\0${read(`/proc/${pid}/environ`)}`;
    out.push({
      pid,
      rss,
      ofChat: /\0(?:CLAUDE_PERSIST_SESSION|CLAUDECODE)=/.test(env),
      engine: pid === self || ENGINE.test(cmd.split('\0').slice(0, 2).join('\0') + '\0'),
      name: cmd.split('\0').join(' ').trim().slice(0, 120),
    });
  }
  return out;
}

export const GUARD_MS = 500;

export function guardMemory(
  log: (message: string) => void,
  io: { memory(): Memory; commands(): Command[]; kill(pid: number): void } = { memory: readMemory, commands: readCommands, kill: (pid) => process.kill(pid, 'SIGKILL') },
): { check(): void; stop(): void } {
  let helpless = false;
  const check = (): void => {
    try {
      const why = tooFull(io.memory());
      if (!why) return void (helpless = false);
      const victim = largestCommand(io.commands());
      if (!victim) {
        if (!helpless) log(`memory: ${why}, and no chat's command is large enough to end`);
        helpless = true;
        return;
      }
      helpless = false;
      io.kill(victim.pid);
      log(`memory: ${why}; ended the largest command of a chat (pid ${victim.pid}, ${(victim.rss / GB).toFixed(1)} GB): ${victim.name}`);
    } catch (err) {
      log(`memory: ${err instanceof Error ? err.message : String(err)}`);
    }
  };
  const timer = setInterval(check, GUARD_MS);
  timer.unref();
  return { check, stop: () => clearInterval(timer) };
}
