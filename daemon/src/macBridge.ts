/**
 * The way from a chat on this server to the owner's Mac: its files, its
 * commands and what is plugged into it.
 *
 * The Mac app offers itself over the connection it already keeps (`macHello`),
 * is pushed one `mac_call` at a time and answers with `macResult`. Nothing is
 * decided here: what a chat may do is asked and kept on the Mac, by the app,
 * so this server cannot grant itself anything.
 *
 * An approval or a command can take far longer than an engine lets one tool
 * call last. So every call is answered within ANSWER_MS: with its result, or
 * with an id to `wait` on.
 */
import { randomUUID } from 'node:crypto';

/** One tool call from a chat, wherever the Mac is connected. */
type MacUse = (sessionId: string, tool: string, args: Record<string, unknown>, signal?: AbortSignal) => Promise<MacResult>;

/** What is open on the Mac, for a newer daemon to carry on with. */
export interface MacOpen {
  macs: MacInfo[];
  calls: Array<{ push: Extract<MacPush, { kind: 'mac_call' }>; run: string; state: MacCallState; output: string; result?: MacResult; settledAt?: number }>;
}

export type MacCallState = 'sent' | 'asking' | 'running' | 'done';

export interface MacResult {
  text: string;
  isError?: boolean;
  image?: { data: string; mimeType: string };
}

/** What a Mac says about itself; `run` is new each time the app starts. */
export interface MacInfo {
  run: string;
  name: string;
  os?: string;
  version?: string;
}

export type MacPush =
  | { kind: 'mac_call'; callId: string; sessionId: string; title: string; tool: string; args: Record<string, unknown> }
  | { kind: 'mac_cancel'; callId: string };

interface Call {
  id: string;
  sessionId: string;
  run: string;
  push: Extract<MacPush, { kind: 'mac_call' }>;
  state: MacCallState;
  output: string;
  result?: MacResult;
  settledAt?: number;
  waiters: Set<() => void>;
}

interface Mac<C> {
  info: MacInfo;
  client: C | null;
  gone?: NodeJS.Timeout;
}

export interface MacBridgeOptions<C> {
  send(client: C, message: MacPush): void;
  title(sessionId: string): string;
  /** How long one tool call may take to answer. */
  answerMs?: number;
  /** How long a Mac that dropped off may take to come back before its calls fail. */
  graceMs?: number;
  log?: (message: string) => void;
}

const ANSWER_MS = 45_000;
const GRACE_MS = 120_000;
const KEEP_MS = 60 * 60_000;

export const MAC_OFFLINE =
  'The Mac is not connected. Claude Persist has to be open on it, with "Let chats use this Mac" on in its Settings. Tell the owner; there is no other way in.';

export class MacBridge<C extends object> {
  /** By app run; the last one to say hello and still connected is the one used. */
  private readonly macs = new Map<string, Mac<C>>();
  private readonly calls = new Map<string, Call>();
  private readonly answerMs: number;
  private readonly graceMs: number;

  /** The newer daemon's bridge, once the Mac talks to that one. */
  private successor: MacUse | null = null;

  constructor(private readonly opts: MacBridgeOptions<C>) {
    this.answerMs = opts.answerMs ?? ANSWER_MS;
    this.graceMs = opts.graceMs ?? GRACE_MS;
  }

  /** The Mac in use now. */
  get current(): MacInfo | null {
    return [...this.macs.values()].filter((m) => m.client).at(-1)?.info ?? null;
  }

  /**
   * A Mac offers itself, or is back after its connection dropped. Its open
   * calls are sent again (it knows the ones it has), and it is told which
   * those are, so that it can end what nobody waits for any more.
   */
  hello(client: C, info: MacInfo): { calls: string[] } {
    if (typeof info.run !== 'string' || !info.run || typeof info.name !== 'string') throw new Error('not a Mac');
    clearTimeout(this.macs.get(info.run)?.gone);
    // One connection is one Mac: it cannot stand for two.
    this.leave(client, info.run);
    this.macs.delete(info.run);
    this.macs.set(info.run, { info, client });
    const open = [...this.calls.values()].filter((c) => c.run === info.run && !c.result);
    for (const call of open) this.opts.send(client, call.push);
    this.opts.log?.(`mac "${info.name}" connected; ${open.length} call(s) open`);
    return { calls: open.map((c) => c.id) };
  }

  /** The owner switched it off on the Mac. */
  bye(client: C): void {
    for (const [run, mac] of this.macs) {
      if (mac.client !== client) continue;
      this.macs.delete(run);
      this.fail(run, 'The owner turned off the use of this Mac.');
    }
  }

  /** The connection closed. */
  leave(client: C, exceptRun?: string): void {
    for (const [run, mac] of this.macs) {
      if (mac.client !== client || run === exceptRun) continue;
      mac.client = null;
      mac.gone = setTimeout(() => {
        this.macs.delete(run);
        this.fail(run, 'The Mac disconnected before answering. Whether it was done is unknown: check before doing it again.');
      }, this.graceMs);
      mac.gone.unref?.();
    }
  }

  progress(client: C, callId: string, state: unknown, output: unknown): void {
    const call = this.owned(client, callId);
    if (!call || call.result) return;
    if (state === 'asking' || state === 'running') call.state = state;
    if (typeof output === 'string') call.output = output;
  }

  result(client: C, callId: string, result: MacResult): void {
    const call = this.owned(client, callId);
    if (call && !call.result) this.settle(call, result);
  }

  /** One tool call from a chat. */
  async use(sessionId: string, tool: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<MacResult> {
    if (this.successor) return this.successor(sessionId, tool, args, signal);
    this.forget();
    if (tool === 'wait' || tool === 'stop') {
      const call = this.calls.get(String(args.id));
      if (!call || call.sessionId !== sessionId) return { text: `Nothing with id ${String(args.id)} is open in this chat.`, isError: true };
      if (tool === 'stop') this.cancel(call);
      const seconds = typeof args.seconds === 'number' ? args.seconds : Infinity;
      return this.answer(call, Math.min(this.answerMs, seconds * 1000), signal, false);
    }
    const mac = [...this.macs.values()].filter((m) => m.client).at(-1);
    if (!mac?.client) return { text: MAC_OFFLINE, isError: true };
    const id = randomUUID().slice(0, 8);
    const push = { kind: 'mac_call' as const, callId: id, sessionId, title: this.opts.title(sessionId), tool, args };
    const call: Call = { id, sessionId, run: mac.info.run, push, state: 'sent', output: '', waiters: new Set() };
    this.calls.set(id, call);
    this.opts.log?.(`mac call ${id} ${tool} from ${sessionId}`);
    this.opts.send(mac.client, push);
    return this.answer(call, this.answerMs, signal, true);
  }

  /** The Mac goes over to a newer daemon: calls under way are waited for there. */
  handOver(successor: MacUse): MacOpen {
    this.successor = successor;
    const open: MacOpen = {
      macs: [...this.macs.values()].map((m) => m.info),
      calls: [...this.calls.values()].map((c) => ({ push: c.push, run: c.run, state: c.state, output: c.output, ...(c.result ? { result: c.result, settledAt: c.settledAt } : {}) })),
    };
    for (const mac of this.macs.values()) clearTimeout(mac.gone);
    this.macs.clear();
    for (const call of this.calls.values()) for (const wake of [...call.waiters]) wake();
    return open;
  }

  /** Carries on for the daemon before this one, as if the Mac had only dropped off for a moment. */
  takeOver(open: MacOpen): void {
    for (const c of open.calls) this.calls.set(c.push.callId, { ...c, id: c.push.callId, sessionId: c.push.sessionId, waiters: new Set() });
    for (const info of open.macs) {
      const mac: Mac<C> = { info, client: {} as C };
      this.macs.set(info.run, mac);
      this.leave(mac.client!);
    }
  }

  private owned(client: C, callId: string): Call | undefined {
    const call = this.calls.get(callId);
    return call && this.macs.get(call.run)?.client === client ? call : undefined;
  }

  private cancel(call: Call): void {
    const client = this.macs.get(call.run)?.client;
    if (!call.result && client) this.opts.send(client, { kind: 'mac_cancel', callId: call.id });
  }

  private settle(call: Call, result: MacResult): void {
    call.result = result;
    call.state = 'done';
    call.settledAt = Date.now();
    for (const wake of [...call.waiters]) wake();
  }

  private fail(run: string, why: string): void {
    for (const call of this.calls.values()) {
      if (call.run === run && !call.result) this.settle(call, { text: call.output ? `${why}\nOutput so far:\n${call.output}` : why, isError: true });
    }
  }

  private async answer(call: Call, ms: number, signal: AbortSignal | undefined, first: boolean): Promise<MacResult> {
    if (!call.result) {
      await new Promise<void>((resolve) => {
        const done = (): void => {
          clearTimeout(timer);
          call.waiters.delete(done);
          signal?.removeEventListener('abort', stopped);
          resolve();
        };
        // Stopped in the chat: what it had just started must not go on without it.
        const stopped = (): void => {
          if (first) this.cancel(call);
          done();
        };
        const timer = setTimeout(done, Math.max(0, ms));
        call.waiters.add(done);
        if (signal?.aborted) stopped();
        else signal?.addEventListener('abort', stopped);
      });
    }
    // Handed over while this waited: the answer comes there now.
    if (this.successor && !call.result) return this.successor(call.sessionId, 'wait', { id: call.id }, signal);
    if (call.result) {
      this.calls.delete(call.id);
      return call.result;
    }
    const mac = this.macs.get(call.run);
    if (!mac?.client) return { text: `The Mac dropped off just now and may come back. Call "wait" with id ${call.id}.` };
    if (call.state === 'asking') return { text: `Not done yet: the owner is being asked on the Mac. Call "wait" with id ${call.id}. If it goes on, say in the chat that an OK is needed on the Mac.` };
    return { text: `Still running, id ${call.id}. Call "wait" for more, or "stop" to end it.${call.output ? `\nOutput so far:\n${call.output}` : ''}` };
  }

  /** Results nobody came back for do not pile up. */
  private forget(): void {
    for (const [id, call] of this.calls) if (call.settledAt && Date.now() - call.settledAt > KEEP_MS) this.calls.delete(id);
  }
}
