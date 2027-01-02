/**
 * A chat's task board: what its main agent says is going on.
 *
 * A chat that runs many subagents scrolls by at hundreds of events a minute,
 * nearly all of them the subagents', so the owner kept asking for a status
 * list. The board is that list, kept current: one note, tasks with stages,
 * and the decisions waiting on the owner. Every write replaces what it
 * changes, so there is nothing to scroll. Only the main agent may write it
 * (see boardTool.ts); an agent finishing never marks a task done.
 *
 * This file is the rules and the storage, and knows nothing of Claude.
 */
import fs from 'node:fs';
import type { Board, BoardChange, BoardChangeKind, BoardDecision, BoardStatus, BoardTask } from '@claude-persist/shared';

export const MAX_OPEN_TASKS = 200;
export const MAX_DONE_TASKS = 100;
export const MAX_CHANGES = 200;
export const MAX_DECISIONS = 5;
/** The chat has the whole of it. */
export const MAX_ANSWER = 300;
const LIMIT = { note: 400, title: 80, line: 120, about: 400, stageNote: 60, stage: 14, outside: 100, question: 120, detail: 300, option: 40 };

export interface TaskPatch {
  id: string;
  title?: string;
  status?: BoardStatus;
  stages?: string[];
  stage?: string;
  line?: string;
  about?: string;
  stage_notes?: Record<string, string>;
  outside?: string;
}

export interface BoardUpdate {
  note?: string;
  now?: string;
  tasks?: TaskPatch[];
  remove_tasks?: string[];
  ask?: Array<{ id: string; title: string; detail?: string; options: string[] }>;
  clear_decisions?: string[];
}

export function emptyBoard(): Board {
  return { updatedAt: 0, tasks: [], decisions: [], changes: [], lastChange: 0 };
}

/** Free text is cut to fit rather than refused: a refusal costs a whole retry over a few letters. */
function fit(text: string, max: number): string {
  const t = text.replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t;
}

function checkId(id: string, what: string): string {
  if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(id)) throw new Error(`${what} id "${id}" must be 1-40 lowercase letters, digits or hyphens`);
  return id;
}

function checkStages(id: string, raw: string[]): string[] {
  const stages = raw.map((s) => s.replace(/\s+/g, ' ').trim());
  // Refused, not cut: "Smoke tests a…" names nothing, and it is on every row.
  const long = stages.find((s) => s.length > LIMIT.stage);
  if (long) throw new Error(`task "${id}" has the stage "${long}"; stage names are at most ${LIMIT.stage} letters, so use one or two short words`);
  if (stages.length < 2 || stages.length > 6) throw new Error(`task "${id}" needs 2 to 6 stages`);
  if (stages.some((s) => !s)) throw new Error(`task "${id}" has an empty stage name`);
  if (new Set(stages.map((s) => s.toLowerCase())).size !== stages.length) throw new Error(`task "${id}" has the same stage twice`);
  return stages;
}

const stageIndex = (stages: string[], name: string): number =>
  stages.findIndex((s) => s.toLowerCase() === fit(name, LIMIT.stage).toLowerCase());

/** "" clears an optional text; undefined leaves it. */
function text(patch: string | undefined, before: string | undefined, max: number): string | undefined {
  return patch === undefined ? before : fit(patch, max) || undefined;
}

function applyTask(before: BoardTask | undefined, patch: TaskPatch, now: number, chatSeq: number): BoardTask {
  const id = checkId(patch.id, 'task');
  const title = text(patch.title, before?.title, LIMIT.title);
  if (!title) throw new Error(`new task "${id}" needs a title`);
  // No default: with one, every task would end up with the same steps, whatever the work.
  const stages = patch.stages ? checkStages(id, patch.stages) : before?.stages;
  if (!stages) throw new Error(`new task "${id}" needs its own stages, 2 to 6 steps that fit this task`);
  const status = patch.status ?? before?.status ?? 'waiting';

  let stage: number;
  if (patch.stage !== undefined) {
    stage = stageIndex(stages, patch.stage);
    if (stage < 0) throw new Error(`task "${id}" has no stage "${patch.stage}"; its stages are ${stages.join(', ')}`);
  } else if (before && patch.stages) {
    // New stage names without saying which one it is at: keep it if it is still there.
    stage = stageIndex(stages, before.stages[before.stage]);
    if (stage < 0) throw new Error(`task "${id}" has new stages: say which one it is at`);
  } else {
    stage = before?.stage ?? 0;
  }

  const notes: Record<string, string> = {};
  for (const [name, value] of Object.entries({ ...before?.stageNotes, ...patch.stage_notes })) {
    const at = stageIndex(stages, name);
    if (at < 0) {
      if (patch.stage_notes && name in patch.stage_notes) throw new Error(`task "${id}" has no stage "${name}" to put a note on`);
      continue; // a note on a stage the task no longer has
    }
    const note = fit(value, LIMIT.stageNote);
    if (note) notes[stages[at]] = note;
    else delete notes[stages[at]];
  }

  const line = text(patch.line, before?.line, LIMIT.line);
  const about = text(patch.about, before?.about, LIMIT.about);
  // Said to be running, and when: nothing here can check it, so it is only as good as its time.
  const outside = status === 'done' ? undefined : text(patch.outside, before?.outside, LIMIT.outside);
  const outsideAt = patch.outside === undefined ? before?.outsideAt : now;
  return {
    id,
    title,
    status,
    stages,
    stage,
    ...(line ? { line } : {}),
    ...(about ? { about } : {}),
    ...(outside ? { outside, outsideAt: outsideAt ?? now } : {}),
    ...(Object.keys(notes).length ? { stageNotes: notes } : {}),
    updatedAt: now,
    ...(status === 'done' ? { doneAt: before?.status === 'done' ? (before.doneAt ?? now) : now } : {}),
    chatSeq,
  };
}

/** What the owner would want to hear about, or null: a reworded line is not news. */
function changeOf(before: BoardTask | undefined, after: BoardTask): { kind: BoardChangeKind; from?: string; to?: string } | null {
  if (!before) return { kind: after.status === 'done' ? 'done' : after.status === 'stuck' ? 'stuck' : 'added' };
  if (before.status !== after.status) {
    if (after.status === 'done') return { kind: 'done' };
    if (after.status === 'stuck') return { kind: 'stuck' };
    if (after.status === 'working') return { kind: before.status === 'waiting' ? 'started' : 'restarted' };
  }
  const from = before.stages[before.stage];
  const to = after.stages[after.stage];
  return after.status !== 'done' && from !== to ? { kind: 'stage', from, to } : null;
}

/**
 * The board after an update, or a thrown reason the main agent can act on.
 * All or nothing: one bad task leaves the whole board as it was.
 */
export function applyUpdate(board: Board, update: BoardUpdate, at: { now: number; chatSeq: number }): Board {
  const touched = [update.tasks, update.remove_tasks, update.ask, update.clear_decisions].some((l) => l && l.length > 0);
  if (update.note === undefined && update.now === undefined && !touched) throw new Error('nothing to update');

  const tasks = new Map(board.tasks.map((t) => [t.id, t]));
  // The first filling of a board is not news: it would be one line per task.
  const firstFill = board.tasks.length === 0 && board.lastChange === 0;
  const news: Array<Omit<BoardChange, 'n' | 'at'>> = [];

  for (const id of update.remove_tasks ?? []) {
    const gone = tasks.get(id);
    if (!gone) throw new Error(`there is no task "${id}" to remove`);
    tasks.delete(id);
    news.push({ taskId: id, title: gone.title, kind: 'removed' });
  }
  for (const patch of update.tasks ?? []) {
    const before = tasks.get(patch.id);
    const after = applyTask(before, patch, at.now, at.chatSeq);
    tasks.set(after.id, after);
    const change = changeOf(before, after);
    if (change) news.push({ taskId: after.id, title: after.title, ...change });
  }

  const all = [...tasks.values()];
  const unfinished = all.filter((t) => t.status !== 'done');
  if (unfinished.length > MAX_OPEN_TASKS) throw new Error(`a board holds at most ${MAX_OPEN_TASKS} open tasks; remove or combine some`);
  const keptDone = new Set(
    all
      .filter((t) => t.status === 'done')
      .sort((a, b) => (b.doneAt ?? 0) - (a.doneAt ?? 0))
      .slice(0, MAX_DONE_TASKS)
      .map((t) => t.id),
  );

  const decisions = new Map(board.decisions.map((d) => [d.id, d]));
  for (const id of update.clear_decisions ?? []) decisions.delete(id); // already gone is fine
  for (const ask of update.ask ?? []) {
    const id = checkId(ask.id, 'decision');
    const title = fit(ask.title, LIMIT.question);
    const options = ask.options.map((o) => fit(o, LIMIT.option)).filter(Boolean);
    if (!title) throw new Error(`decision "${id}" needs a question`);
    if (options.length < 2 || options.length > 4 || new Set(options).size !== options.length) {
      throw new Error(`decision "${id}" needs 2 to 4 different options`);
    }
    const detail = ask.detail ? fit(ask.detail, LIMIT.detail) : '';
    const before = decisions.get(id);
    const same = before && before.title === title && before.options.join('\n') === options.join('\n');
    const decision: BoardDecision = {
      id,
      title,
      ...(detail ? { detail } : {}),
      options,
      askedAt: same ? before.askedAt : at.now,
      // The same question said again keeps its answer; a different one under the same id asks afresh.
      ...(same && before.answer ? { answer: before.answer } : {}),
    };
    decisions.set(id, decision);
  }
  if (decisions.size > MAX_DECISIONS) throw new Error(`at most ${MAX_DECISIONS} decisions can wait at once; clear the answered ones`);

  const open = (id: string) => all.some((t) => t.id === id && t.status !== 'done');
  if (update.now && !open(update.now)) throw new Error(`"now" must be an open task; there is none called "${update.now}"`);
  // Finished or removed, it is no longer what the main agent is on.
  const wanted = update.now ?? board.now;
  const current = wanted && open(wanted) ? wanted : undefined;

  let n = board.lastChange;
  const changes = firstFill ? [] : news.map((c) => ({ ...c, n: ++n, at: at.now }));
  const note = text(update.note, board.note, LIMIT.note);
  return {
    ...(note ? { note } : {}),
    ...(current ? { now: current } : {}),
    updatedAt: at.now,
    tasks: all.filter((t) => t.status !== 'done' || keptDone.has(t.id)),
    decisions: [...decisions.values()],
    changes: [...board.changes, ...changes].slice(-MAX_CHANGES),
    lastChange: n,
  };
}

export function summary(board: Board): string {
  const count = (s: BoardStatus) => board.tasks.filter((t) => t.status === s).length;
  const waiting = board.decisions.filter((d) => !d.answer).length;
  return (
    `${board.tasks.length} tasks: ${count('working')} working, ${count('stuck')} stuck, ${count('waiting')} waiting, ${count('done')} done` +
    (board.decisions.length ? `; ${waiting} decision(s) waiting on the owner, ${board.decisions.length - waiting} answered and to clear` : '')
  );
}

export interface BoardEvents {
  /** The board changed, or went away. */
  changed(sessionId: string, board: Board | null): void;
  /** A question newly put to the owner. */
  asked(sessionId: string, decision: BoardDecision): void;
  /** A question answered, cleared or replaced. */
  settled(sessionId: string, decisionId: string): void;
}

/** Every chat's board, each in its own file, read on first use. */
export class Boards {
  private readonly cache = new Map<string, Board | null>();

  constructor(
    private readonly fileFor: (sessionId: string) => string,
    private readonly events: BoardEvents,
    private readonly now: () => number = Date.now,
  ) {}

  get(sessionId: string): Board | null {
    const held = this.cache.get(sessionId);
    if (held !== undefined) return held;
    const file = this.fileFor(sessionId);
    let board: Board | null = null;
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as Board;
      if (!Array.isArray(raw.tasks) || !Array.isArray(raw.decisions) || !Array.isArray(raw.changes)) throw new Error('not a board');
      board = raw;
    } catch (err) {
      // None yet is the usual case. One that cannot be read is put aside, not written over.
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        try {
          fs.renameSync(file, `${file}.unreadable`);
        } catch {
          // nothing more to be done
        }
      }
    }
    this.cache.set(sessionId, board);
    return board;
  }

  /** Read again when next asked for: another version of the daemon has been writing it. */
  forget(sessionId: string): void {
    this.cache.delete(sessionId);
  }

  /** Throws the reason when the update does not make sense; the board is then unchanged. */
  update(sessionId: string, update: BoardUpdate, chatSeq: number): Board {
    const before = this.get(sessionId) ?? emptyBoard();
    const after = applyUpdate(before, update, { now: this.now(), chatSeq });
    this.put(sessionId, after);
    const was = new Map(before.decisions.map((d) => [d.id, d]));
    const is = new Map(after.decisions.map((d) => [d.id, d]));
    for (const d of before.decisions) {
      if (!d.answer && is.get(d.id)?.askedAt !== d.askedAt) this.events.settled(sessionId, d.id);
    }
    for (const d of after.decisions) {
      if (!d.answer && was.get(d.id)?.askedAt !== d.askedAt) this.events.asked(sessionId, d);
    }
    return after;
  }

  /**
   * The owner's answer reached the chat: one of the options, words of their own,
   * or that they skip it. The first one stands; a late or unknown one changes nothing.
   */
  answer(sessionId: string, decisionId: string, option: string): void {
    const board = this.get(sessionId);
    const decision = board?.decisions.find((d) => d.id === decisionId);
    const said = option.trim();
    if (!board || !decision || decision.answer || !said) return;
    const answer = said.length > MAX_ANSWER ? `${said.slice(0, MAX_ANSWER)}…` : said;
    this.put(sessionId, { ...board, decisions: board.decisions.map((d) => (d === decision ? { ...d, answer } : d)) });
    this.events.settled(sessionId, decisionId);
  }

  /** A fork starts from the same tasks; the original's open questions stay the original's. */
  copy(from: string, to: string): void {
    const board = this.get(from);
    if (board) this.put(to, { ...board, now: undefined, decisions: [] });
  }

  remove(sessionId: string): void {
    const board = this.get(sessionId);
    this.cache.delete(sessionId);
    fs.rmSync(this.fileFor(sessionId), { force: true });
    for (const d of board?.decisions ?? []) if (!d.answer) this.events.settled(sessionId, d.id);
    if (board) this.events.changed(sessionId, null);
  }

  /** Written aside and renamed, and only then believed: a failed write is an error, not a board that vanishes on restart. */
  private put(sessionId: string, board: Board): void {
    const file = this.fileFor(sessionId);
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(board), { mode: 0o600 });
    fs.renameSync(tmp, file);
    this.cache.set(sessionId, board);
    this.events.changed(sessionId, board);
  }
}
