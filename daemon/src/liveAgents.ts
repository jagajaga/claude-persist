/**
 * The subagents at work in a chat, from Claude's own task reports: what each
 * one is, how many steps it has taken, the tool it used last, and which board
 * task it belongs to. None of it is written to the chat or the board.
 *
 * The main agent names the task by putting `[task:<id>]` in the subagent's
 * prompt. A subagent's own helpers belong to the task it belongs to.
 */
import type { BoardAgent } from '@claude-persist/shared';

const MAX_LINKS = 500;
const ENDED = new Set(['completed', 'failed', 'killed', 'stopped']);

/** How a message says its work is for later. */
const LATER = /^(after|afterwards|later|then|next|when|once)\b/i;
const WRAPPER = /^(<agent-message\b[^>]*>|.{0,80} sent a message( while you were working)?:)$/;
const TAG = /\[task:\s*([a-z0-9][a-z0-9-]{0,39})\s*\]/gi;

/**
 * The board task a prompt is for: the one its first line names. Tags further
 * down are about other agents' work -- a manager's orders name every task --
 * and a first line with several is for none of them.
 */
export function taskTag(text: unknown): string | undefined {
  if (typeof text !== 'string') return undefined;
  // Claude puts lines of its own above a message one agent sends another.
  const first = text.split('\n').find((line) => line.trim() && !WRAPPER.test(line.trim())) ?? '';
  const named = new Set([...first.matchAll(TAG)].map((m) => m[1].toLowerCase()));
  return named.size === 1 ? [...named][0] : undefined;
}

interface Live extends BoardAgent {
  parent?: string;
  runId?: string;
  background: boolean;
}

export class LiveAgents {
  private readonly live = new Map<string, Live>();
  /** Outlives the agent: one resumed later, often without the tag, keeps its task. */
  private readonly links = new Map<string, string>();
  private listed = new Set<string>();
  /** What each agent was last asked to do, in a few words. Kept as long as its task is. */
  private readonly doing = new Map<string, string>();
  /**
   * @param original The call that first created an agent, as Claude keeps it.
   *   Every event of an agent is labelled with that one, but the start of a
   *   resumed agent names the call that resumed it instead.
   */
  constructor(private readonly original: (id: string) => string | undefined = () => undefined) {}

  /** The call that created each agent: its events are labelled with it. Outlives the agent, so its work can still be read. */
  private readonly calls = new Map<string, string>();

  /** The call that started this agent, if it is known. */
  callOf(id: string): string | undefined {
    return this.calls.get(id);
  }

  /** It has stopped, or was never seen working here. */
  isDone(id: string): boolean {
    return !this.live.has(id);
  }

  /** Read one message from Claude; anything that is not about a task is ignored. */
  note(msg: Record<string, unknown>, now = Date.now()): void {
    if (msg.type === 'result' && !msg.parent_tool_use_id) {
      // The turn is over, so nothing it was waiting on can still be running.
      for (const [id, a] of this.live) if (!a.background) this.live.delete(id);
      return;
    }
    if (msg.type === 'assistant') return this.orders(msg);
    if (msg.type !== 'system') return;
    if (msg.subtype === 'background_tasks_changed') return this.level(msg.tasks);
    const id = typeof msg.task_id === 'string' ? msg.task_id : undefined;
    if (!id) return;
    const runId = typeof msg.run_id === 'string' ? msg.run_id : undefined;
    const current = this.live.get(id);
    // Runs of one task sort by id: this is about a run that a newer one replaced.
    if (current?.runId && runId && runId < current.runId) return;

    switch (msg.subtype) {
      case 'task_started': {
        if (msg.ambient || msg.skip_transcript) return;
        if (msg.task_type !== 'local_agent' && !msg.subagent_type) return; // a shell, not an agent
        const named = typeof msg.tool_use_id === 'string' ? msg.tool_use_id : undefined;
        const call = this.calls.get(id) ?? this.original(id) ?? named;
        // Newly created, it belongs to what its parent works on now. Resumed, it
        // may be on anything: a manager's task today says nothing about it.
        const created = call !== undefined && call === named;
        const parent = created && typeof msg.parent_task_id === 'string' ? this.links.get(msg.parent_task_id) : undefined;
        const task = taskTag(msg.prompt) ?? taskTag(msg.description) ?? this.links.get(id) ?? parent;
        if (task) this.link(id, task);
        if (call) {
          this.calls.delete(id);
          this.calls.set(id, call);
          for (const oldest of this.calls.keys()) {
            if (this.calls.size <= MAX_LINKS) break;
            this.calls.delete(oldest);
          }
        }
        this.live.set(id, {
          id,
          description: describe(msg.description),
          startedAt: now,
          steps: 0,
          parent: typeof msg.parent_task_id === 'string' ? msg.parent_task_id : undefined,
          runId,
          background: msg.is_backgrounded !== false,
        });
        return;
      }
      case 'task_progress': {
        if (!current) return;
        const steps = (msg.usage as { tool_uses?: unknown } | undefined)?.tool_uses;
        if (typeof steps === 'number') current.steps = steps;
        if (typeof msg.last_tool_name === 'string') current.lastTool = msg.last_tool_name;
        return;
      }
      case 'task_updated': {
        const patch = (msg.patch ?? {}) as Record<string, unknown>;
        if (typeof patch.status === 'string' && ENDED.has(patch.status)) this.live.delete(id);
        else if (current && typeof patch.is_backgrounded === 'boolean') current.background = patch.is_backgrounded;
        return;
      }
      case 'task_notification':
        this.live.delete(id);
        return;
    }
  }

  /**
   * A message to an agent can give it another task. One already at work takes
   * it without being started again, so the message is the only word of it.
   */
  private orders(msg: Record<string, unknown>): void {
    const content = (msg.message as { content?: unknown } | undefined)?.content;
    if (!Array.isArray(content)) return;
    for (const block of content as Array<{ type?: string; name?: string; input?: { to?: unknown; message?: unknown } }>) {
      if (block?.type !== 'tool_use' || block.name !== 'SendMessage') continue;
      this.order(block.input);
    }
  }

  /**
   * One message to an agent. One that names a task is new work for it, and its
   * summary says what: the agent's own name is only what it was first made
   * for, and helpers are reused for days.
   */
  order(input: unknown): void {
    const { to, message, summary } = (input ?? {}) as { to?: unknown; message?: unknown; summary?: unknown };
    const task = taskTag(message);
    if (typeof to !== 'string' || !task) return;
    const what = typeof summary === 'string' ? summary.replace(/\s+/g, ' ').trim() : '';
    if (LATER.test(what)) return; // to do once what it is on now is finished
    this.link(to, task);
    if (what) this.doing.set(to, what.slice(0, 100));
    else this.doing.delete(to);
  }

  /** Claude's process is gone, and its agents with it. Their tasks are remembered for a resume. */
  clear(): void {
    this.live.clear();
    this.listed.clear();
  }

  list(): BoardAgent[] {
    const helpers = new Map<string, Set<string>>();
    for (const { id, parent } of this.live.values()) {
      const task = this.links.get(id);
      if (parent && task) helpers.set(parent, (helpers.get(parent) ?? new Set()).add(task));
    }
    return [...this.live.values()].map(({ runId: _run, background: _bg, parent: _parent, ...agent }) => {
      const task = this.links.get(agent.id);
      const described = { ...agent, description: this.doing.get(agent.id) ?? agent.description };
      // With helpers on several tasks it manages them all, whichever it last heard about.
      const manages = (helpers.get(agent.id)?.size ?? 0) > 1;
      return task && !manages ? { ...described, task } : described;
    });
  }

  /**
   * Every background task alive, whole. One that was on the list and no longer
   * is has ended, even if its own ending was never reported. One never on it
   * may simply not be listed, so it is left alone.
   */
  private level(tasks: unknown): void {
    if (!Array.isArray(tasks)) return;
    const ids = new Set(tasks.map((t) => (t as { task_id?: unknown } | null)?.task_id).filter((v): v is string => typeof v === 'string'));
    for (const id of this.listed) if (!ids.has(id)) this.live.delete(id);
    this.listed = ids;
  }

  private link(id: string, task: string): void {
    this.links.delete(id); // re-inserted, so the oldest go first
    this.links.set(id, task);
    for (const oldest of this.links.keys()) {
      if (this.links.size <= MAX_LINKS) break;
      if (this.live.has(oldest)) break;
      this.links.delete(oldest);
      this.doing.delete(oldest);
    }
  }
}

function describe(raw: unknown): string {
  const text = typeof raw === 'string' ? raw.replace(/\[task:[^\]]*\]/gi, '').replace(/\s+/g, ' ').trim() : '';
  return text ? text.slice(0, 100) : 'Agent';
}
