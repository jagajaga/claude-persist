// A minimal Agent Client Protocol (ACP) client: newline-delimited JSON-RPC 2.0
// over a child process's stdio, as `agy acp` speaks it. `codex app-server`
// speaks the same framing (without the "jsonrpc" field), so Codex chats use it
// too, under their own name.
//
// Only what a chat needs: requests with their answers, notifications both
// ways, and requests the agent makes of us (permission prompts), answered by
// whatever the handler resolves to.
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';

/** A JSON-RPC error the agent answered with. */
export class AcpError extends Error {
  constructor(
    message: string,
    readonly code: number | null,
  ) {
    super(message);
  }
}

export interface AcpCommand {
  cmd: string;
  args: string[];
}

export interface AcpHandlers {
  /** A notification from the agent, `session/update` above all. */
  notification(method: string, params: Record<string, unknown>): void;
  /** A request from the agent; what it resolves to is the answer. */
  request(method: string, params: Record<string, unknown>, id: string | number): Promise<unknown>;
  /** The process ended, for whatever reason. */
  exit(code: number | null, signal: string | null, stderrTail: string): void;
}

/** How long a closing agent gets to go on its own before it is killed. */
const KILL_GRACE_MS = 2000;

export class AcpConnection {
  private readonly child: ChildProcessWithoutNullStreams;
  private nextId = 1;
  private readonly waiting = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  private buffer = '';
  /** The last of stderr, for saying why the agent died. Never logged as is: it may name the account. */
  private stderrTail = '';
  private exited = false;

  constructor(
    command: AcpCommand,
    cwd: string,
    private readonly handlers: AcpHandlers,
    extraEnv: NodeJS.ProcessEnv = {},
    /** Who the agent is, in the errors it ends turns with. */
    private readonly label = 'Antigravity',
  ) {
    this.child = spawn(command.cmd, command.args, { cwd, stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, ...extraEnv } });
    this.child.stdout.setEncoding('utf8');
    this.child.stdout.on('data', (chunk: string) => this.onData(chunk));
    this.child.stderr.setEncoding('utf8');
    this.child.stderr.on('data', (chunk: string) => {
      this.stderrTail = (this.stderrTail + chunk).slice(-2000);
    });
    // A write to a process that has gone fails asynchronously; the exit handler says what happened.
    this.child.stdin.on('error', () => undefined);
    const onGone = (code: number | null, signal: NodeJS.Signals | null): void => {
      if (this.exited) return;
      this.exited = true;
      const why = new AcpError(`${this.label} stopped${code !== null ? ` (exit ${code})` : signal ? ` (${signal})` : ''}`, null);
      for (const w of this.waiting.values()) w.reject(why);
      this.waiting.clear();
      this.handlers.exit(code, signal, this.stderrTail);
    };
    this.child.on('exit', onGone);
    this.child.on('error', (err) => {
      this.stderrTail += `\n${err.message}`;
      onGone(null, null);
    });
  }

  get alive(): boolean {
    return !this.exited;
  }

  get pid(): number | undefined {
    return this.child.pid;
  }

  request<T = Record<string, unknown>>(method: string, params: Record<string, unknown>): Promise<T> {
    if (this.exited) return Promise.reject(new AcpError(`${this.label} is not running`, null));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.waiting.set(id, { resolve: resolve as (v: unknown) => void, reject });
      this.write({ jsonrpc: '2.0', id, method, params });
    });
  }

  /** A notification; without `params` it is sent with none (Codex's `initialized` takes none). */
  notify(method: string, params?: Record<string, unknown>): void {
    if (!this.exited) this.write({ jsonrpc: '2.0', method, ...(params ? { params } : {}) });
  }

  /** Ask it to stop; killed outright if it has not gone in a moment. Resolves once it has. */
  close(): Promise<void> {
    if (this.exited) return Promise.resolve();
    return new Promise((resolve) => {
      this.child.once('exit', () => resolve());
      try {
        this.child.stdin.end();
        this.child.kill('SIGTERM');
      } catch {
        // already gone
      }
      setTimeout(() => {
        if (!this.exited) {
          try {
            this.child.kill('SIGKILL');
          } catch {
            // already gone
          }
        }
      }, KILL_GRACE_MS).unref();
    });
  }

  private write(message: unknown): void {
    try {
      this.child.stdin.write(`${JSON.stringify(message)}\n`);
    } catch {
      // the exit handler reports it
    }
  }

  private onData(chunk: string): void {
    this.buffer += chunk;
    let newline: number;
    while ((newline = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, newline).trim();
      this.buffer = this.buffer.slice(newline + 1);
      if (!line) continue;
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue; // not protocol: a stray log line
      }
      this.dispatch(msg);
    }
  }

  private dispatch(msg: Record<string, unknown>): void {
    const method = typeof msg.method === 'string' ? msg.method : null;
    const params = (msg.params && typeof msg.params === 'object' ? msg.params : {}) as Record<string, unknown>;
    if (method && msg.id !== undefined && msg.id !== null) {
      const id = msg.id as string | number;
      this.handlers.request(method, params, id).then(
        (result) => this.write({ jsonrpc: '2.0', id, result }),
        (err: unknown) =>
          this.write({ jsonrpc: '2.0', id, error: { code: -32603, message: err instanceof Error ? err.message : String(err) } }),
      );
      return;
    }
    if (method) {
      this.handlers.notification(method, params);
      return;
    }
    if (typeof msg.id !== 'number') return;
    const waiter = this.waiting.get(msg.id);
    if (!waiter) return;
    this.waiting.delete(msg.id);
    if (msg.error && typeof msg.error === 'object') {
      const e = msg.error as { message?: unknown; code?: unknown };
      waiter.reject(new AcpError(typeof e.message === 'string' ? e.message : `${this.label} refused`, typeof e.code === 'number' ? e.code : null));
    } else {
      waiter.resolve(msg.result ?? {});
    }
  }
}
