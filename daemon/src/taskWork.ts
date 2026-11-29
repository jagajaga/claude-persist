/**
 * What is really running on each task of a board.
 *
 * A board says what its main agent last wrote, and that goes out of date the
 * moment an agent starts or stops. In two busy chats nearly every task
 * disagreed with what was running: "waiting" with agents on it, "working" with
 * nothing on it, one stage marked while agents worked on three. So what is
 * running comes only from Claude's own reports, and the board is compared
 * with it: the phone shows this, and the main agent is told of every
 * difference each time it updates its board.
 */
import type { Board, BoardAgent, BoardTask, TaskWork } from '@claude-persist/shared';

export interface Running {
  agents: BoardAgent[];
  commands: BoardAgent[];
  /** The main agent is in a turn. */
  inTurn: boolean;
}

/** Words that name no part of the work: a label with one says nothing about a stage called that. */
const COMMON = new Set(['live', 'done', 'other', 'others', 'next', 'running']);

/**
 * The stage a piece of work is on: the one it names, else the only one whose
 * name is in what it says it is doing, so "Checking the Maps privacy result"
 * is on Maps. Two that fit, or none, and it is not known: no guessing.
 */
export function stageOf(task: BoardTask, work: BoardAgent): string | undefined {
  if (work.stage) {
    const named = task.stages.find((s) => s.toLowerCase() === work.stage?.trim().toLowerCase());
    if (named) return named;
  }
  const words = ` ${work.description.toLowerCase().replace(/['’]s\b/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ')} `;
  const fits = task.stages.filter((s) => {
    const name = s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
    return name.length > 2 && !COMMON.has(name) && words.includes(` ${name} `);
  });
  return fits.length === 1 ? fits[0] : undefined;
}

/** The task the main agent itself is on: the one it named, else the only one it could be. */
export function mainTask(board: Board, running: Running): string | undefined {
  // Between turns it does nothing itself; a command it waits for is shown as a command.
  if (!running.inTurn) return undefined;
  const open = board.tasks.filter((t) => t.status !== 'done');
  if (board.now && open.some((t) => t.id === board.now)) return board.now;
  const taken = new Set([...running.agents, ...running.commands].map((w) => w.task));
  const left = open.filter((t) => t.status === 'working' && !taken.has(t.id));
  return running.agents.length === 0 && left.length === 1 ? left[0].id : undefined;
}

/** Everything running, each with its task and stage where they are on the board. */
export function placed(board: Board | null, running: Running): BoardAgent[] {
  const tasks = new Map((board?.tasks ?? []).map((t) => [t.id, t]));
  return [...running.agents, ...running.commands].map(({ stage: _said, ...work }) => {
    const task = work.task ? tasks.get(work.task) : undefined;
    const stage = task ? stageOf(task, { ...work, stage: _said }) : undefined;
    return stage ? { ...work, stage } : work;
  });
}

export function taskWork(board: Board | null, running: Running): Record<string, TaskWork> {
  const work: Record<string, TaskWork> = {};
  if (!board) return work;
  const known = new Set(board.tasks.map((t) => t.id));
  const at = (id: string): TaskWork => (work[id] ??= { agents: 0, commands: 0, main: false, stages: {} });
  for (const w of placed(board, running)) {
    if (!w.task || !known.has(w.task)) continue;
    const t = at(w.task);
    if (w.kind === 'command') t.commands++;
    else t.agents++;
    if (w.stage) t.stages[w.stage] = (t.stages[w.stage] ?? 0) + 1;
  }
  const main = mainTask(board, running);
  if (main) at(main).main = true;
  return work;
}

const some = (n: number, what: string) => (n === 1 ? `1 ${what}` : `${n} ${what}s`);
const MAX_SAID = 24;

/** Where the board and what is running disagree, each said so the main agent can put it right. */
export function differences(board: Board, running: Running): string[] {
  const work = taskWork(board, running);
  const known = new Map(board.tasks.map((t) => [t.id, t]));
  const said: string[] = [];
  for (const t of board.tasks) {
    const w = work[t.id];
    const busy = w ? [w.agents && some(w.agents, 'agent'), w.commands && some(w.commands, 'command')].filter(Boolean).join(' and ') : '';
    if (t.status !== 'working' && busy) said.push(`"${t.id}" is ${t.status}, but ${busy} running on it`);
    else if (t.status === 'working' && !w && !t.outside) {
      said.push(`"${t.id}" is working, but nothing is running on it: if you are on it yourself, send now: "${t.id}"; if its work runs where Claude cannot see it, say where in "outside"; otherwise it is waiting or stuck`);
    }
  }
  const all = placed(board, running);
  for (const w of all) {
    const what = `${w.kind ?? 'agent'} ${w.id} ("${w.description}")`;
    const task = w.task ? known.get(w.task) : undefined;
    if (w.task && !task) said.push(`${what} is on "${w.task}", which is not on the board`);
    // A command watches a task as a whole as often as not; an agent works on some part of it.
    else if (task && !w.stage && !w.kind) said.push(`${what} is on "${task.id}", at no known stage: say which of ${task.stages.join(', ')}`);
  }
  if (all.some((w) => w.task && (!known.has(w.task) || (!w.stage && !w.kind)))) {
    said.push('put agents in their place with "agents" here, without sending them a message');
  }
  return said.length > MAX_SAID ? [...said.slice(0, MAX_SAID), `and ${said.length - MAX_SAID} more, listed once these are right`] : said;
}

/**
 * Put each agent or command where the main agent says it is. All of it or none:
 * every place is checked before any is changed.
 */
export function assignWork(
  board: Board | null,
  live: { has(id: string): boolean; assign(id: string, ref: { task: string; stage?: string }): boolean },
  places: Array<{ id: string; task: string; stage?: string }>,
): void {
  const refs = places.map(({ id, task, stage }) => {
    if (!live.has(id)) throw new Error(`nothing called "${id}" is running`);
    const on = board?.tasks.find((t) => t.id === task);
    if (!on) throw new Error(`there is no task "${task}"`);
    const named = stage === undefined ? undefined : on.stages.find((s) => s.toLowerCase() === stage.trim().toLowerCase());
    if (stage !== undefined && !named) throw new Error(`task "${task}" has no stage "${stage}"; its stages are ${on.stages.join(', ')}`);
    return { id, ref: { task, ...(named ? { stage: named } : {}) } };
  });
  for (const { id, ref } of refs) live.assign(id, ref);
}
