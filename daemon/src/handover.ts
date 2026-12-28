/**
 * Updating the daemon without cutting a chat off.
 *
 * A chat's work lives in this process's children: end the process and every
 * turn, agent and background command dies with it. So a new version does not
 * replace the running one, it starts beside it:
 *
 * 1. The new daemon asks the running one to hand over (`handover` op).
 * 2. The old one lets go of the socket, the gateway and the lock at once, and
 *    keeps only the chats that have something open. From then on it is a
 *    *holder*, reachable on a socket of its own in ~/.claude-persist/held.
 * 3. The new daemon serves every client. What concerns a held chat it passes to
 *    the holder and passes the answers back, so nobody can tell the difference.
 * 4. Each held chat moves as soon as it can: at once with its engine and all when
 *    a keeper has that (see keeper.ts), else when nothing runs in it. The
 *    holder closes it, says so, and the new daemon opens it from disk.
 * 5. Holding nothing any more, the old one exits.
 *
 * A chat is only ever open in one process: the holder closes it before it says
 * so, and the new daemon refuses to open one that is held.
 */
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { ENGINE_STATE, type EngineRef } from './engines.js';

/** Both sides must speak the same version of this; otherwise the update waits for a quiet moment instead. */
export const HANDOVER = 1;

/** What the holder answers for a chat that has just left it: ask again here. */
export const MOVED = 'This chat has moved to the new version of the server';

type Json = Record<string, unknown>;

/** One held chat as its holder sees it: enough to answer for it without asking. */
export interface HeldState {
  sessionId: string;
  meta: Json;
  info: Json;
  activity: Json;
  view: Json;
}

const REQUEST_MS = 60_000;

/** Messages as lines over a socket, taken strictly in order. */
export class Wire {
  private buffer = '';
  private readonly queue: Json[] = [];
  private pumping = false;
  private nextId = 1;
  private readonly waiting = new Map<number, { resolve(v: unknown): void; reject(e: Error): void; timer: NodeJS.Timeout }>();
  closed = false;

  constructor(
    private readonly socket: net.Socket,
    private readonly onMessage: (message: Json) => void,
    onClose: () => void,
  ) {
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => {
      this.buffer += chunk;
      const lines = this.buffer.split('\n');
      this.buffer = lines.pop() ?? '';
      for (const line of lines) {
        try {
          if (line.trim()) this.queue.push(JSON.parse(line) as Json);
        } catch {
          // not ours
        }
      }
      this.pump();
    });
    const gone = (): void => {
      if (this.closed) return;
      this.closed = true;
      for (const w of this.waiting.values()) {
        clearTimeout(w.timer);
        w.reject(new Error('The server was being updated. Try again.'));
      }
      this.waiting.clear();
      onClose();
    };
    socket.on('close', gone);
    socket.on('error', gone);
  }

  send(message: Json): void {
    if (!this.closed && !this.socket.destroyed) this.socket.write(`${JSON.stringify(message)}\n`);
  }

  request<T = unknown>(req: Json, timeoutMs = REQUEST_MS): Promise<T> {
    if (this.closed) return Promise.reject(new Error('The server was being updated. Try again.'));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiting.delete(id);
        reject(new Error(`No answer to ${String(req.op)}`));
      }, timeoutMs);
      this.waiting.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
      this.send({ ...req, id });
    });
  }

  close(): void {
    this.socket.end();
  }

  /**
   * After an answer the rest waits a tick: whoever asked sees it, and can send
   * it on, before the event that followed it. An app that attaches would
   * otherwise get the chat's next event ahead of the chat.
   */
  private pump(): void {
    if (this.pumping) return;
    this.pumping = true;
    const next = (): void => {
      for (let m = this.queue.shift(); m; m = this.queue.shift()) {
        if (m.kind !== 'response') {
          this.onMessage(m);
          continue;
        }
        const w = this.waiting.get(m.id as number);
        if (w) {
          this.waiting.delete(m.id as number);
          clearTimeout(w.timer);
          if (m.ok) w.resolve(m.result);
          else w.reject(new Error(String(m.error)));
        }
        setImmediate(next);
        return;
      }
      this.pumping = false;
    };
    next();
  }
}

/** Listens for the new daemon on a socket only this user can open. */
export function serveWire(file: string, accept: (socket: net.Socket) => void): Promise<net.Server> {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.rmSync(file, { force: true });
  const server = net.createServer(accept);
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(file, () => {
      fs.chmodSync(file, 0o600);
      resolve(server);
    });
  });
}

function connect(file: string): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(file);
    socket.once('connect', () => resolve(socket));
    socket.once('error', reject);
  });
}

/**
 * Whether a daemon of version `ours` makes way for one of version `next`: only
 * for a newer one. A window that finds nobody serving, in the moment between
 * two daemons, starts its own; that one must not replace the one just started,
 * nor an older window bring its older version back.
 */
export function makesWay(ours: string | null, next: string | null): boolean {
  if (!ours || !next) return true; // a checkout, which has no version
  const [a, b] = [ours, next].map((v) => v.split('.').map(Number)) as [number[], number[]];
  for (let i = 0; i < 3; i++) if ((a[i] ?? 0) !== (b[i] ?? 0)) return (b[i] ?? 0) > (a[i] ?? 0);
  return false;
}

/** Asks the daemon serving `socketPath` to hand over. Throws when it will not, and nothing has changed then. */
export async function askToHandOver(socketPath: string, req: { pid: number; entry: string; version: string | null }): Promise<Json> {
  const wire = new Wire(await connect(socketPath), () => undefined, () => undefined);
  try {
    const hello = await wire.request<Json>({ op: 'hello', protocolVersion: 0 }, 5000);
    if (hello.handover !== HANDOVER) throw new Error(`the running server (${String(hello.version)}) cannot hand over`);
    return await wire.request<Json>({ op: 'handover', ...req }, 15_000);
  } finally {
    wire.close();
  }
}

export interface HeldEvents {
  /** Something a held chat has for its clients. */
  push(message: Json): void;
  /** The chat changed in the list. */
  state(state: HeldState): void;
  /**
   * It is this daemon's from now on, with the engine that runs it: null when
   * nothing runs in it any more, undefined when word of it was lost.
   */
  released(sessionId: string, meta: Json, engine: EngineRef | null | undefined): void;
  /** Its holder is gone without having let go of it. */
  lost(state: HeldState): void;
  log(message: string): void;
}

interface Holder {
  file: string;
  wire: Wire;
  pid: number;
  /** The folder it runs from, not to be cleaned away. */
  dir: string;
}

const RECONNECT_MS = 500;

/** The new daemon's side: the chats older versions still hold. */
export class HeldChats {
  private readonly holders = new Map<string, Holder>();
  private readonly states = new Map<string, HeldState & { holder: string }>();

  constructor(
    private readonly dir: string,
    private readonly on: HeldEvents,
    private readonly alive: (pid: number) => boolean,
  ) {}

  /** Finds every older version still holding chats. Before serving anyone: what is held must be known first. */
  async find(): Promise<void> {
    let files: string[] = [];
    try {
      files = fs.readdirSync(this.dir).filter((f) => f.endsWith('.sock') && !f.endsWith('.http.sock'));
    } catch {
      return; // no update has ever been handed over here
    }
    await Promise.all(files.map((f) => this.link(path.join(this.dir, f))));
  }

  private async link(file: string): Promise<boolean> {
    let holder: Holder | null = null;
    try {
      const wire = new Wire(
        await connect(file),
        (m) => this.received(file, m),
        () => {
          if (holder && this.holders.get(file) === holder) this.dropped(holder);
        },
      );
      const hello = await wire.request<{ pid: number; dir: string; held: HeldState[] }>({ op: 'heldHello', engines: ENGINE_STATE }, 10_000);
      holder = { file, wire, pid: hello.pid, dir: hello.dir };
      this.holders.set(file, holder);
      const has = new Set(hello.held.map((s) => s.sessionId));
      for (const state of hello.held) {
        this.states.set(state.sessionId, { ...state, holder: file });
        this.on.state(state);
      }
      // Let go of while the link was down.
      for (const [id, s] of [...this.states]) if (s.holder === file && !has.has(id)) this.release(id, s.meta, undefined);
      this.on.log(`an older version (pid ${hello.pid}) still works on ${hello.held.length} chat(s); each moves here when it is done`);
      return true;
    } catch {
      return false;
    }
  }

  /** The link broke: the holder finished and left, crashed, or is only briefly unreachable. */
  private dropped(holder: Holder): void {
    this.holders.delete(holder.file);
    const retry = async (): Promise<void> => {
      if (await this.link(holder.file)) return;
      if (this.alive(holder.pid)) {
        setTimeout(() => void retry(), RECONNECT_MS).unref();
        return;
      }
      fs.rmSync(holder.file, { force: true });
      fs.rmSync(httpSocketOf(holder.file), { force: true });
      const left = [...this.states.values()].filter((s) => s.holder === holder.file);
      for (const s of left) this.states.delete(s.sessionId);
      this.on.log(`the older version (pid ${holder.pid}) has left${left.length ? ` with ${left.length} chat(s) still open` : ''}`);
      for (const s of left) this.on.lost(s);
    };
    void retry();
  }

  private received(file: string, m: Json): void {
    if (m.kind === 'held_state') {
      const state = m.state as HeldState;
      // A chat it let go of, or never had: up to 1.0.200 an older version could open one again as it left.
      if (!this.states.has(state.sessionId)) return;
      this.states.set(state.sessionId, { ...state, holder: file });
      this.on.state(state);
    } else if (m.kind === 'held_released') {
      this.release(String(m.sessionId), m.meta as Json, (m.engine ?? null) as EngineRef | null);
    } else {
      this.on.push(m);
    }
  }

  private release(sessionId: string, meta: Json, engine: EngineRef | null | undefined): void {
    this.states.delete(sessionId);
    this.on.released(sessionId, meta, engine);
  }

  has(sessionId: string): boolean {
    return this.states.has(sessionId);
  }

  get(sessionId: string): HeldState | undefined {
    return this.states.get(sessionId);
  }

  get ids(): string[] {
    return [...this.states.keys()];
  }

  /** Folders of versions still running. */
  get dirs(): string[] {
    return [...this.holders.values()].map((h) => h.dir);
  }

  /** Passes a request on to the holder of the chat it is about. */
  request<T = unknown>(sessionId: string, req: Json): Promise<T> {
    const holder = this.holders.get(this.states.get(sessionId)?.holder ?? '');
    if (!holder) return Promise.reject(new Error('This chat is between two versions of the server. Try again in a moment.'));
    return holder.wire.request<T>(req);
  }

  /** Something every holder should know, such as an account chosen for all chats. */
  tell(req: Json): void {
    for (const h of this.holders.values()) void h.wire.request(req).catch((err: unknown) => this.on.log(`an older version refused ${String(req.op)}: ${String(err)}`));
  }

  /** Where the holder of this chat answers its engine's tool calls. */
  httpSocket(sessionId: string): string | undefined {
    const file = this.states.get(sessionId)?.holder;
    return file && httpSocketOf(file);
  }

  forget(sessionId: string): void {
    this.states.delete(sessionId);
  }

  /** This daemon hands over itself: the next one links to the holders. */
  close(): void {
    const all = [...this.holders.values()];
    this.holders.clear();
    this.states.clear();
    for (const h of all) h.wire.close();
  }
}

export const httpSocketOf = (file: string): string => file.replace(/\.sock$/, '.http.sock');

export interface HoldingHost {
  /** The chats still open here. */
  ids(): string[];
  state(sessionId: string): HeldState;
  movable(sessionId: string): boolean;
  /** Can it go on elsewhere as it is, turn and all? */
  portable(sessionId: string): boolean;
  /** Closes the chat for good; it is opened elsewhere next. With `leave` its engine goes on, and this says where. */
  close(sessionId: string, leave: boolean): Promise<EngineRef | null>;
  /** A client's request, or one of the newer daemon's own. */
  handle(req: Json): unknown;
  /** Nothing is held any more. */
  empty(): void;
  /** Nobody has come for the chats: start a daemon. */
  respawn(attempt: number): void;
  log(message: string): void;
}

export interface HoldingOptions {
  everyMs?: number;
  lonelyMs?: number;
}

type MacAnswer = { text: string; isError?: boolean };
const MAC_LINK_MS = 45_000;

/** The old daemon's side: it finishes the chats it holds and lets go of them one by one. */
export class Holding {
  private link: Wire | null = null;
  private readonly sent = new Map<string, string>();
  private readonly moving = new Map<string, Promise<void>>();
  private readonly quiet = new Map<string, number>();
  private readonly macCalls = new Map<string, (r: MacAnswer) => void>();
  private macId = 1;
  private flushing = false;
  private aloneSince = Date.now();
  private respawns = 0;
  private left = false;
  /** The newer daemon can take up engines as this one leaves them. */
  private takesEngines = false;
  private readonly timer: NodeJS.Timeout;
  private readonly lonelyMs: number;

  constructor(
    private readonly host: HoldingHost,
    opts: HoldingOptions = {},
  ) {
    this.lonelyMs = opts.lonelyMs ?? 20_000;
    this.timer = setInterval(() => this.tick(), opts.everyMs ?? 1000);
  }

  accept(socket: net.Socket): void {
    const wire: Wire = new Wire(
      socket,
      (m) => void this.answer(wire, m),
      () => {
        if (this.link !== wire) return;
        this.link = null;
        this.aloneSince = Date.now();
        for (const settle of [...this.macCalls.values()]) settle({ text: 'The server was updated while this was asked of the Mac. Whether it was done is unknown: check before doing it again.', isError: true });
      },
    );
  }

  private async answer(wire: Wire, m: Json): Promise<void> {
    const reply = (body: Json): void => wire.send({ kind: 'response', id: m.id, ...body });
    try {
      if (m.op === 'heldHello') {
        const before = this.link;
        this.link = wire;
        this.takesEngines = m.engines === ENGINE_STATE;
        this.respawns = 0;
        // What can go, goes now.
        setImmediate(() => this.tick());
        if (before && before !== wire) before.close();
        this.sent.clear();
        const held = this.host.ids().filter((id) => !this.moving.has(id)).map((id) => this.host.state(id));
        for (const s of held) this.sent.set(s.sessionId, JSON.stringify(s));
        reply({ ok: true, result: { pid: process.pid, dir: process.argv[1] ?? '', held } });
        return;
      }
      if (m.op === 'heldMac') {
        this.macCalls.get(String(m.call))?.(m.result as MacAnswer);
        reply({ ok: true, result: null });
        return;
      }
      if (typeof m.sessionId === 'string') {
        await this.moving.get(m.sessionId);
        if (!this.host.ids().includes(m.sessionId)) throw new Error(MOVED);
        this.quiet.delete(m.sessionId);
      }
      reply({ ok: true, result: await this.host.handle(m) });
    } catch (err) {
      reply({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  }

  push(message: Json): void {
    this.link?.send(message);
  }

  /** Something about a chat may have changed: the newer daemon hears of it before anything that follows. */
  changed(): void {
    if (this.flushing) return;
    this.flushing = true;
    queueMicrotask(() => {
      this.flushing = false;
      this.flush();
    });
  }

  flush(): void {
    if (!this.link) return;
    for (const id of this.host.ids()) {
      if (this.moving.has(id)) continue;
      const state = this.host.state(id);
      const text = JSON.stringify(state);
      if (this.sent.get(id) === text) continue;
      this.sent.set(id, text);
      this.link.send({ kind: 'held_state', state });
    }
  }

  /** A tool call for the owner's Mac, which is connected to the newer daemon. */
  async mac(sessionId: string, tool: string, args: Json, signal?: AbortSignal): Promise<MacAnswer> {
    const until = Date.now() + MAC_LINK_MS;
    while (!this.link && Date.now() < until && !signal?.aborted) await new Promise((r) => setTimeout(r, 100));
    if (!this.link) return { text: 'The server is being updated. Try again in a minute.', isError: true };
    const call = String(this.macId++);
    return new Promise((resolve) => {
      const stop = (): void => this.push({ kind: 'held_mac_stop', call });
      this.macCalls.set(call, (r) => {
        this.macCalls.delete(call);
        signal?.removeEventListener('abort', stop);
        resolve(r);
      });
      this.push({ kind: 'held_mac', call, sessionId, tool, args });
      if (signal?.aborted) stop();
      else signal?.addEventListener('abort', stop);
    });
  }

  private tick(): void {
    if (!this.link) {
      if (Date.now() - this.aloneSince > this.lonelyMs) {
        this.aloneSince = Date.now();
        this.host.respawn(this.respawns++);
      }
      if (this.host.ids().length === 0) this.leave();
      return;
    }
    for (const id of this.host.ids()) {
      if (this.moving.has(id)) continue;
      if (this.takesEngines && this.host.portable(id)) {
        this.moving.set(id, this.move(id, true));
        continue;
      }
      // Twice in a row: a queued message starts its turn right after the last one ends.
      const count = this.host.movable(id) ? (this.quiet.get(id) ?? 0) + 1 : 0;
      this.quiet.set(id, count);
      if (count >= 2) this.moving.set(id, this.move(id, false));
    }
    if (this.host.ids().length === 0) this.leave();
  }

  private async move(id: string, leave: boolean): Promise<void> {
    const { meta } = this.host.state(id);
    let engine: EngineRef | null | undefined = null;
    try {
      engine = await this.host.close(id, leave);
    } catch (err) {
      this.host.log(`closing ${id} before it moved: ${String(err)}`);
    }
    this.sent.delete(id);
    this.quiet.delete(id);
    // Sent before anyone waiting for the move is told to ask elsewhere.
    this.push({ kind: 'held_released', sessionId: id, meta, engine });
    this.moving.delete(id);
    this.host.log(`session ${id} moved to the new version${engine ? ' with its engine running' : ''}`);
  }

  private leave(): void {
    if (this.left || this.moving.size > 0) return;
    this.left = true;
    clearInterval(this.timer);
    this.host.empty();
  }

  stop(): void {
    clearInterval(this.timer);
    this.link?.close();
  }
}
