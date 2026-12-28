/**
 * Keeps the engines (Claude Code, Codex, Antigravity) running while daemons
 * come and go: `node keeper.js <socket>`.
 *
 * An engine talks over its stdin and stdout, and ends when whoever holds the
 * other ends does. So the daemon does not hold them, this does. It passes lines
 * between an engine and its owner, a daemon connected to the socket, and knows
 * nothing of what they mean but for one thing: which questions of the engine
 * are still unanswered. What the owner says it has dealt with is let go of,
 * together with a note of where its chat stood then. An owner that goes, on
 * purpose or not, leaves a line of what is not dealt with, and the next one
 * takes the note and carries on from there.
 *
 * It is kept this small because it is the part that cannot be updated without
 * ending the engines in it: each daemon version starts a keeper of its own, and
 * one with no engines left exits.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

type Json = Record<string, unknown>;

export interface EngineStart {
  id: string;
  /** The chat it works for. */
  session: string;
  engine: string;
  command: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
}

export interface KeptEngine {
  id: string;
  session: string;
  engine: string;
  command: string;
  pid: number | null;
  /** Somebody is connected to it. */
  owned: boolean;
  /** Where its chat stood after `acked`, as its owner last said. */
  state: unknown;
}

export interface KeeperOptions {
  /** How long engines run with nobody connected, at most. */
  unownedMs?: number;
  /** How long a keeper with nothing to keep stays. */
  emptyMs?: number;
  /** Lines waiting for an owner beyond this many characters hold the engine up. */
  maxWaiting?: number;
}

/** The question a line asks of its reader, or the one it answers or takes back. */
export function questionIn(line: string, from: 'engine' | 'owner'): { asks?: string; settles?: string } {
  // Most lines are words streaming by.
  if (!line.includes('"control_') && !line.includes('"id"')) return {};
  let m: Json;
  try {
    m = JSON.parse(line) as Json;
  } catch {
    return {};
  }
  if (m.type === 'control_request') return { asks: String(m.request_id) };
  if (m.type === 'control_cancel_request') return { settles: String(m.request_id) };
  if (m.type === 'control_response') return { settles: String((m.response as Json | undefined)?.request_id) };
  if (m.type !== undefined || m.id === undefined || m.id === null) return {};
  if (typeof m.method === 'string') return { asks: JSON.stringify(m.id) };
  return from === 'owner' ? { settles: JSON.stringify(m.id) } : {};
}

/** Whole lines out of a stream. */
export function lines(onLine: (line: string) => void): (chunk: string) => void {
  let rest: string[] = [];
  return (chunk) => {
    const parts = chunk.split('\n');
    if (parts.length === 1) {
      rest.push(chunk);
      return;
    }
    parts[0] = rest.join('') + parts[0];
    rest = [parts.pop()!];
    for (const line of parts) if (line.trim()) onLine(line);
  };
}

class Engine {
  private readonly child: ChildProcess;
  private seq = 0;
  private acked = 0;
  /** The last line any owner was sent. It may have acted on it, whatever it said of it. */
  private told = 0;
  private state: unknown = null;
  /** Lines the owner has not dealt with. */
  private waiting: Array<{ seq: number; line: string }> = [];
  private size = 0;
  /** The engine's questions nobody has answered, by id. */
  private readonly open = new Map<string, { seq: number; line: string }>();
  private owner: net.Socket | null = null;
  private exit: Json | null = null;
  unownedSince = Date.now();
  private abandoned = false;

  constructor(
    private readonly start: EngineStart,
    private readonly maxWaiting: number,
    private readonly gone: () => void,
  ) {
    this.child = spawn(start.command, start.args, { cwd: start.cwd, env: start.env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    this.child.stdout!.setEncoding('utf8').on(
      'data',
      lines((line) => this.said(line)),
    );
    this.child.stderr!.setEncoding('utf8').on('data', (text: string) => this.tell({ err: text }));
    this.child.stdin!.on('error', () => undefined);
    // 'close' and not 'exit': what it said last comes before word of its end.
    this.child.on('close', (code, signal) => this.ended({ exit: { code, signal } }));
    this.child.on('error', (err: NodeJS.ErrnoException) => {
      if (this.child.pid === undefined) this.ended({ exit: { code: null, signal: null, error: err.message, errno: err.code } });
    });
  }

  get info(): KeptEngine {
    const { id, session, engine, command } = this.start;
    return { id, session, engine, command, pid: this.child.pid ?? null, owned: this.owner !== null, state: this.state };
  }

  private tell(message: Json): void {
    if (this.owner && !this.owner.destroyed) this.owner.write(`${JSON.stringify(message)}\n`);
  }

  private said(line: string): void {
    const seq = ++this.seq;
    const q = questionIn(line, 'engine');
    if (q.asks) this.open.set(q.asks, { seq, line });
    if (q.settles) this.open.delete(q.settles);
    this.waiting.push({ seq, line });
    this.size += line.length;
    this.tell({ out: seq, line });
    if (this.owner) this.told = seq;
    if (this.size > this.maxWaiting) this.child.stdout!.pause();
  }

  private ended(exit: Json): void {
    if (this.exit) return;
    this.exit = exit;
    this.tell(exit);
    if (this.owner) this.gone();
  }

  /** `owner` takes over from whoever was connected. */
  own(owner: net.Socket): void {
    const before = this.owner;
    this.owner = owner;
    if (before && before !== owner) before.destroy();
    this.tell({ pid: this.child.pid ?? null });
    // Dealt with but for the answer: asked again.
    for (const q of this.open.values()) if (q.seq <= this.acked) this.tell({ out: q.seq, line: q.line, again: true });
    for (const { seq, line } of this.waiting) this.tell({ out: seq, line, ...(seq <= this.told ? { told: true } : {}) });
    this.told = this.seq;
    if (this.exit) {
      this.tell(this.exit);
      this.gone();
    }
  }

  received(from: net.Socket, m: Json): void {
    if (from !== this.owner) return;
    if (typeof m.in === 'string') {
      const q = questionIn(m.in, 'owner');
      if (q.settles) this.open.delete(q.settles);
      if (!this.child.stdin!.destroyed) this.child.stdin!.write(`${m.in}\n`);
    }
    if (typeof m.ack === 'number') {
      this.acked = Math.max(this.acked, m.ack);
      this.state = m.state;
      let n = 0;
      while (n < this.waiting.length && this.waiting[n]!.seq <= this.acked) this.size -= this.waiting[n++]!.line.length;
      this.waiting.splice(0, n);
      if (this.size <= this.maxWaiting / 2) this.child.stdout!.resume();
    }
    if (m.end) this.child.stdin!.end();
    if (typeof m.kill === 'string') this.kill(m.kill as NodeJS.Signals);
    if (m.leave) {
      this.tell({ left: true });
      this.disowned(from);
    }
  }

  disowned(by: net.Socket): void {
    if (this.owner !== by) return;
    this.owner = null;
    this.unownedSince = Date.now();
  }

  get unowned(): boolean {
    return this.owner === null;
  }

  kill(signal: NodeJS.Signals): void {
    if (this.exit) return;
    try {
      this.child.kill(signal);
    } catch {
      // gone
    }
  }

  /** Nobody came back for it. */
  abandon(): void {
    if (this.exit) return this.gone();
    if (this.abandoned) return;
    this.abandoned = true;
    this.child.stdin!.end();
    this.kill('SIGTERM');
    setTimeout(() => this.kill('SIGKILL'), 3000).unref();
    this.child.once('close', () => this.gone());
  }
}

export class Keeper {
  private readonly engines = new Map<string, Engine>();
  private readonly connections = new Set<net.Socket>();
  private readonly timer: NodeJS.Timeout;
  private emptySince = Date.now();
  readonly server: net.Server;

  constructor(
    file: string,
    private readonly done: () => void,
    private readonly opts: KeeperOptions = {},
  ) {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    this.server = net.createServer((socket) => this.accept(socket));
    // Listening before anyone can see it: a daemon looks for the file.
    this.server.listen(`${file}.new`, () => {
      fs.chmodSync(`${file}.new`, 0o600);
      fs.renameSync(`${file}.new`, file);
    });
    this.timer = setInterval(() => this.tick(), Math.min(5_000, (opts.emptyMs ?? 20_000) / 4));
  }

  private accept(socket: net.Socket): void {
    this.connections.add(socket);
    let mine: Engine | null = null;
    const over = (): void => {
      this.connections.delete(socket);
      mine?.disowned(socket);
    };
    socket.on('error', over);
    socket.on('close', over);
    socket.setEncoding('utf8').on(
      'data',
      lines((line) => {
        const m = JSON.parse(line) as Json;
        if (mine) return mine.received(socket, m);
        if (m.start) {
          const start = m.start as EngineStart;
          mine = this.start(start);
          mine.own(socket);
        } else if (typeof m.join === 'string') {
          mine = this.engines.get(m.join) ?? null;
          if (mine) mine.own(socket);
          else socket.end(`${JSON.stringify({ exit: { code: null, signal: null, error: 'it has ended' } })}\n`);
        } else if (m.list) {
          socket.write(`${JSON.stringify({ pid: process.pid, dir: process.argv[1] ?? '', engines: [...this.engines.values()].map((e) => e.info) })}\n`);
        }
      }),
    );
  }

  private start(start: EngineStart): Engine {
    const engine = new Engine(start, this.opts.maxWaiting ?? 64 << 20, () => {
      if (this.engines.get(start.id) === engine) this.engines.delete(start.id);
      this.emptySince = Date.now();
    });
    this.engines.set(start.id, engine);
    return engine;
  }

  private tick(): void {
    const now = Date.now();
    for (const e of this.engines.values()) if (e.unowned && now - e.unownedSince > (this.opts.unownedMs ?? 60 * 60_000)) e.abandon();
    // A connection is a daemon that may start one any time.
    if (this.engines.size === 0 && this.connections.size === 0 && now - this.emptySince > (this.opts.emptyMs ?? 20_000)) this.stop();
  }

  stop(): void {
    clearInterval(this.timer);
    this.server.close();
    for (const c of this.connections) c.destroy();
    this.done();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const file = process.argv[2]!;
  const ms = Number(process.env.CLAUDE_PERSIST_UNOWNED_MS);
  new Keeper(
    file,
    () => {
      fs.rmSync(file, { force: true });
      process.exit(0);
    },
    ms ? { unownedMs: ms } : {},
  );
  // Meant for the daemon that started it, not for the engines.
  for (const s of ['SIGINT', 'SIGHUP', 'SIGPIPE'] as const) process.on(s, () => undefined);
}
