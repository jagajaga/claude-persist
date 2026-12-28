/**
 * The daemon's side of the keeper (keeper.ts): starting engines in it, and
 * taking up those an earlier daemon left running.
 *
 * An EngineProcess looks like a child process to whoever talks to the engine
 * (the Agent SDK, AcpConnection), and can besides be let go of without ending
 * the engine. For the next daemon to carry on from there it has to know where
 * the chat stood, so whoever reads the engine's lines says when it has dealt
 * with one, and is asked for the chat's state then. Both go to the keeper
 * together: after a crash the next daemon gets the last state and exactly the
 * lines that came after it.
 */
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { lines, type EngineStart, type KeptEngine } from './keeper.js';

type Json = Record<string, unknown>;

/** The form of the state chats leave with their engines. A daemon takes up only what it knows how to read. */
export const ENGINE_STATE = 1;

/** Where a running engine is, for the daemon that takes it up. */
export interface EngineRef {
  file: string;
  id: string;
  engine: string;
  state: unknown;
}

const SAVE_MS = 100;
const LEAVE_MS = 3_000;
const START_MS = 10_000;

function connect(file: string): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(file);
    socket.once('connect', () => resolve(socket));
    socket.once('error', reject);
  });
}

export interface EngineProcessOptions {
  /** Read by the Agent SDK, whose messages name themselves: see `handledMessage`. */
  claude?: boolean;
  /** What to do with a question an earlier owner was sent and did not answer; an answer instead of the line, or nothing to pass it on. */
  again?(line: Json): Json | undefined;
}

/** One engine in a keeper. Emits 'exit' (code, signal) and 'error', as a child process does. */
export class EngineProcess extends EventEmitter {
  readonly stdin: Writable;
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  pid: number | undefined;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  killed = false;
  /** The chat as it stands; null while it cannot be carried on from. Asked when a line has been dealt with. */
  snapshot: () => unknown = () => null;
  /** Set by a reader of single lines, in place of `stdout`. */
  onLine: ((line: string) => void) | null = null;
  /** User messages passed on to Claude Code so far. */
  messagesIn = 0;

  private socket: net.Socket | null = null;
  private readonly unsent: Json[] = [];
  private handledSeq = 0;
  private savedSeq = 0;
  private saveTimer: NodeJS.Timeout | null = null;
  private saveSoon = false;
  private letGo = false;
  private over = false;
  private leaving: (() => void) | null = null;
  /** Where in the engine's output each message of Claude's is, by its uuid, until it is dealt with. */
  private readonly messages = new Map<string, number>();
  /** Questions of Claude's passed on and not answered. */
  private readonly asked = new Set<string>();

  constructor(
    readonly ref: { file: string; id: string; engine: string },
    connected: Promise<net.Socket>,
    first: Json,
    private readonly opts: EngineProcessOptions = {},
  ) {
    super();
    const feed = lines((line) => this.input(line));
    this.stdin = new Writable({
      decodeStrings: false,
      write: (chunk: string | Buffer, _enc, done) => {
        feed(chunk.toString());
        done();
      },
      final: (done) => {
        if (!this.letGo) this.send({ end: true });
        done();
      },
    });
    this.stdin.on('error', () => undefined);
    connected.then(
      (socket) => {
        this.socket = socket;
        socket.on('error', () => undefined);
        socket.on('close', () => this.ended(null, 'SIGKILL'));
        socket.setEncoding('utf8').on(
          'data',
          lines((line) => this.received(JSON.parse(line) as Json)),
        );
        socket.write(`${JSON.stringify(first)}\n`);
        for (const m of this.unsent.splice(0)) this.send(m);
      },
      (err: unknown) => this.failed(err instanceof Error ? err : new Error(String(err))),
    );
  }

  private send(m: Json): void {
    if (this.over) return;
    if (!this.socket) this.unsent.push(m);
    else if (!this.socket.destroyed) this.socket.write(`${JSON.stringify(m)}\n`);
  }

  private input(line: string): void {
    if (this.letGo) return;
    if (this.opts.claude) {
      const m = JSON.parse(line) as Json;
      if (m.type === 'user') this.messagesIn++;
      if (m.type === 'control_response') this.asked.delete(String((m.response as Json | undefined)?.request_id));
    }
    this.send({ in: line });
  }

  private received(m: Json): void {
    if ('pid' in m) this.pid = (m.pid as number | null) ?? undefined;
    else if (typeof m.out === 'number') this.line(m.out, String(m.line), m.again === true, m.told === true);
    else if (typeof m.err === 'string') this.stderr.write(m.err);
    else if (m.left) this.leaving?.();
    else if (m.exit) {
      const e = m.exit as { code: number | null; signal: NodeJS.Signals | null; error?: string; errno?: string };
      if (e.error) this.failed(Object.assign(new Error(e.error), { code: e.errno }));
      else this.ended(e.code, e.signal);
    }
  }

  private line(seq: number, line: string, again: boolean, told: boolean): void {
    if (this.letGo) return;
    if (this.onLine) {
      this.onLine(line);
      if (!again) this.handled(seq);
      return;
    }
    if (this.opts.claude) {
      const m = JSON.parse(line) as Json;
      if (typeof m.uuid === 'string') this.messages.set(m.uuid, seq);
      if (m.type === 'control_request') {
        const id = String(m.request_id);
        // Claude Code asks for a permission again itself when a new reader introduces itself.
        if (this.asked.has(id)) return;
        const answer = again || told ? this.opts.again?.(m) : undefined;
        if (answer) return this.send({ in: JSON.stringify(answer) });
        this.asked.add(id);
      } else if (m.type === 'control_cancel_request') this.asked.delete(String(m.request_id));
    }
    this.stdout.write(`${line}\n`);
  }

  /** The Agent SDK gave out this message, and it has been dealt with. */
  handledMessage(uuid: unknown): void {
    const seq = typeof uuid === 'string' ? this.messages.get(uuid) : undefined;
    if (seq === undefined) return;
    for (const [id, at] of this.messages) {
      if (at > seq) break;
      this.messages.delete(id);
    }
    this.handled(seq);
  }

  private handled(seq: number): void {
    this.handledSeq = Math.max(this.handledSeq, seq);
    // Words streaming by change little, and there are many.
    if (!this.saveTimer) this.saveTimer = setTimeout(() => this.save(), SAVE_MS).unref();
  }

  /** The chat changed in a way that must not happen twice: said to the keeper as soon as this line is done with. */
  changed(): void {
    if (this.saveSoon || this.letGo) return;
    this.saveSoon = true;
    // After what the line set off at once, promises included.
    setImmediate(() => {
      this.saveSoon = false;
      this.save();
    });
  }

  private save(): void {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = null;
    if (this.letGo || this.over) return;
    this.savedSeq = this.handledSeq;
    this.send({ ack: this.savedSeq, state: this.snapshot() });
  }

  /**
   * Lets go of the engine, which goes on. Resolves with what the next daemon
   * needs once the keeper has it all; null when it could not be reached, and
   * the engine is lost.
   */
  async leave(): Promise<EngineRef | null> {
    const state = this.snapshot();
    this.save();
    this.letGo = true;
    const left = await new Promise<boolean>((resolve) => {
      if (this.over) return resolve(false);
      const t = setTimeout(() => resolve(false), LEAVE_MS);
      this.leaving = () => {
        clearTimeout(t);
        resolve(true);
      };
      this.once('exit', () => resolve(false));
      this.send({ leave: true });
    });
    this.over = true;
    this.socket?.end();
    return left ? { ...this.ref, state } : null;
  }

  kill(signal: NodeJS.Signals = 'SIGTERM'): boolean {
    if (this.letGo) return true;
    this.killed = true;
    this.send({ kill: signal });
    return true;
  }

  private failed(err: Error): void {
    if (this.over) return;
    this.over = true;
    this.stdout.end();
    this.emit('error', err);
  }

  private ended(code: number | null, signal: NodeJS.Signals | null): void {
    if (this.over || this.letGo) return;
    this.over = true;
    this.exitCode = code;
    this.signalCode = signal;
    this.stderr.end();
    this.socket?.end();
    // Everything it said is read before its end is known.
    this.stdout.end();
    let said = false;
    const say = (): void => {
      if (said) return;
      said = true;
      this.emit('exit', code, signal);
    };
    if (this.onLine) return say();
    this.stdout.once('end', () => setImmediate(say));
    setTimeout(say, 1_000).unref(); // nobody is reading
  }
}

/** Starts engines in this daemon's keeper, and finds the ones left in others. */
export class Engines {
  private readonly file: string;
  private keeper: Promise<net.Socket> | null = null;

  constructor(
    private readonly dir: string,
    private readonly log: (message: string) => void = () => undefined,
    private readonly program = path.join(path.dirname(fileURLToPath(import.meta.url)), 'keeper.js'),
  ) {
    this.file = path.join(dir, `${process.pid}-${randomUUID().slice(0, 8)}.sock`);
  }

  /** Our keeper, started when there is a first engine for it. This connection keeps it from leaving when it has none. */
  private ready(): Promise<net.Socket> {
    this.keeper ??= (async () => {
      fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      const child = spawn(process.execPath, [this.program, this.file], {
        detached: true,
        stdio: 'ignore',
        cwd: os.homedir(),
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      });
      let failed: Error | null = null;
      child.once('error', (err) => (failed = err));
      child.once('exit', (code) => (failed ??= new Error(`the keeper ended (${String(code)})`)));
      child.unref();
      for (const until = Date.now() + START_MS; ; ) {
        const socket = await connect(this.file).catch(() => null);
        if (socket) {
          this.log(`keeper started (pid ${child.pid})`);
          socket.on('error', () => undefined);
          socket.on('close', () => (this.keeper = null));
          return socket;
        }
        if (failed) throw failed;
        if (Date.now() > until) throw new Error('the keeper did not start');
        await new Promise((r) => setTimeout(r, 15));
      }
    })();
    this.keeper.catch((err: unknown) => {
      this.keeper = null;
      this.log(`keeper: ${String(err)}`);
    });
    return this.keeper;
  }

  start(what: Omit<EngineStart, 'id'>, opts?: EngineProcessOptions): EngineProcess {
    const id = randomUUID();
    return new EngineProcess(
      { file: this.file, id, engine: what.engine },
      this.ready().then(() => connect(this.file)),
      { start: { ...what, id } },
      opts,
    );
  }

  join(ref: EngineRef, opts?: EngineProcessOptions): EngineProcess {
    const { file, id, engine } = ref;
    return new EngineProcess({ file, id, engine }, connect(file), { join: id }, opts);
  }

  /** Every keeper and what runs in it. */
  async list(): Promise<Array<{ file: string; dir: string; engines: KeptEngine[] }>> {
    let files: string[] = [];
    try {
      files = fs.readdirSync(this.dir).filter((f) => f.endsWith('.sock'));
    } catch {
      return [];
    }
    const found = await Promise.all(files.map((f) => this.ask(path.join(this.dir, f))));
    return found.filter((k) => k !== null);
  }

  private async ask(file: string): Promise<{ file: string; dir: string; engines: KeptEngine[] } | null> {
    const socket = await connect(file).catch(() => null);
    if (!socket) {
      fs.rmSync(file, { force: true }); // ended without cleaning up
      return null;
    }
    return new Promise((resolve) => {
      const t = setTimeout(() => socket.destroy(), 5_000);
      socket.on('error', () => undefined);
      socket.on('close', () => {
        clearTimeout(t);
        resolve(null);
      });
      socket.setEncoding('utf8').on(
        'data',
        lines((line) => {
          resolve({ file, ...(JSON.parse(line) as { dir: string; engines: KeptEngine[] }) });
          socket.end();
        }),
      );
      socket.write(`${JSON.stringify({ list: true })}\n`);
    });
  }

  /** Ends an engine nobody will take up. */
  end(file: string, id: string): void {
    const p = new EngineProcess({ file, id, engine: '' }, connect(file), { join: id });
    p.onLine = () => undefined;
    p.on('error', () => undefined);
    p.kill('SIGTERM');
    const hard = setTimeout(() => p.kill('SIGKILL'), 3_000);
    p.once('exit', () => clearTimeout(hard));
  }
}

/** Plain data with its Maps, Sets and gaps, as JSON can carry it. */
export function freeze(value: unknown): unknown {
  if (value instanceof Map) return { $map: [...value].map(([k, v]) => [freeze(k), freeze(v)]) };
  if (value instanceof Set) return { $set: [...value].map(freeze) };
  if (Array.isArray(value)) return value.map(freeze);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined).map(([k, v]) => [k, freeze(v)]));
  return value;
}

export function thaw(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(thaw);
  if (!value || typeof value !== 'object') return value;
  const o = value as Json;
  if (Array.isArray(o.$map)) return new Map(o.$map.map((e) => (e as unknown[]).map(thaw) as [unknown, unknown]));
  if (Array.isArray(o.$set)) return new Set(o.$set.map(thaw));
  return Object.fromEntries(Object.entries(o).map(([k, v]) => [k, thaw(v)]));
}

/** The named fields of an object, frozen: what it takes to put another like it in the same place. */
export function fieldsOf(target: object, names: readonly string[]): Json {
  const from = target as Json;
  return Object.fromEntries(names.filter((n) => from[n] !== undefined).map((n) => [n, freeze(from[n])]));
}

/** Puts them back. Maps and Sets are filled rather than replaced: others may hold on to them. */
export function setFields(target: object, names: readonly string[], from: Json): void {
  const to = target as Json;
  for (const n of names) {
    if (!(n in from)) continue;
    const value = thaw(from[n]);
    const at = to[n];
    if (at instanceof Map) {
      at.clear();
      for (const [k, v] of value as Map<unknown, unknown>) at.set(k, v);
    } else if (at instanceof Set) {
      at.clear();
      for (const v of value as Set<unknown>) at.add(v);
    } else to[n] = value;
  }
}
