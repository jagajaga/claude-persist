/** One line of each chat's board, for the list of chats: what it is doing, and what it asks. */
import type { Board, ChatHead } from '@claude-persist/shared';

/** Null when the board has nothing to say in the list. */
export function chatHead(sessionId: string, board: Board | null, working: boolean): ChatHead | null {
  if (!board) return null;
  const head: ChatHead = { sessionId };
  const open = board.tasks.filter((t) => t.status !== 'done');
  const task = working ? open.find((t) => t.id === board.now) ?? open.find((t) => t.status === 'working') : undefined;
  if (task) {
    head.line = task.line || task.title;
    // `stage` is the one being worked on, so half of it counts.
    if (task.stages.length > 0) head.progress = (Math.min(task.stage, task.stages.length - 1) + 0.5) / task.stages.length;
  }
  const [ask] = board.decisions.filter((d) => !d.answer).sort((a, b) => b.askedAt - a.askedAt);
  if (ask) {
    head.ask = ask.title;
    head.askedAt = ask.askedAt;
  }
  return task || ask ? head : null;
}
