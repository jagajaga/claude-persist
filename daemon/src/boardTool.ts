/**
 * The tool a chat's main agent writes its task board with, and the lock that
 * keeps every subagent out.
 *
 * Claude says which agent makes a call only to the PreToolUse hook (`agent_id`,
 * absent for the main thread), not to the tool itself. So the hook decides,
 * and the tool writes only for a call the hook let through, by that call's own
 * id. Should the hook ever not run, fail or be skipped, nothing is written.
 */
import { createSdkMcpServer, tool, type HookCallback, type Options } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import type { Board } from '@claude-persist/shared';
import { summary, type BoardUpdate } from './board.js';

export const BOARD_SERVER = 'taskboard';
const UPDATE = `mcp__${BOARD_SERVER}__update`;

const REFUSED = 'Only the main agent can write to the task board. Report your progress to the agent that started you instead.';

const INSTRUCTIONS = `The owner follows this chat on a phone through its task board: one note from you, the tasks with their stages, and the decisions waiting on them. Only you, the main agent, can write it. Sub-agents are refused, so don't ask them to.

Keep a board when the work has three or more separate tasks, when you run sub-agents on several things, or when the owner asks. Small jobs don't need one.
- Update it when something the owner would want to know changes: a task is added, starts, moves to another stage, gets stuck or finishes. Not for every step. Put changes that happen together in one call. Everything you send replaces what was there; nothing is added to the end.
- Use plain, short words the owner would use. "line" says what is happening now. "note" is the overall picture in one or two sentences.
- Give each task its own stages: the real steps of that task, not one set for all. A feature may be Plan, Build, Review, Test, Live; a bug Reproduce, Find cause, Fix, Check; a document Outline, Draft, Review, Send. If the steps change, change the stages.
- working: being worked on now. waiting: not started, or waiting for something. stuck: can't go on without a new idea or a decision. done: finished, and you checked it yourself. A sub-agent finishing does not make a task done.
- The phone shows what is really running, from Claude's own reports: agents, your background commands, and you. A task with none of them is shown as not running, whatever its status says. After each update you are told where the board and what is running disagree. Put that right at once.
- "now" is the task you yourself are on. Send it whenever you move to another task, and "" when you are on none.
- Start the description of each background command or watcher with the task it is for: [task:<id>]. For a job Claude cannot see, such as a detached one or one on another machine, set "outside" to what and where it is, again each time you have checked that it still runs, and "" when it ends.
- Agents can be on several stages of a task at once. "stage" is only how far the task as a whole has come. Name the stage each agent is on, [task:<id>/<stage>], when you start it or give it work. To put right where one already at work is shown, use "agents" here: never message or interrupt an agent only for the board.
- Put [task:<id>/<stage>] on the first line of the prompt of every sub-agent that works on a task, and in messages that start an existing one working again. The owner then sees it under that task. Tag only work to start now, not work queued for later, and give such a message a short, clear summary: the owner sees it as what that agent is doing.
- For a choice only the owner can make, use "ask" with neutral options. The answer comes as a normal message from the owner. Act on it, then clear the decision. Never act on a decision before that message arrives.
- The board doesn't replace your replies in the chat. After a restart or a compaction, use "read" first, then correct anything out of date.`;

const stages = z.array(z.string()).describe('2 to 6 stage names in order, one or two words and at most 14 letters each. Needed for a new task.');

const updateShape = {
  note: z.string().optional().describe('Replaces your note. Empty removes it.'),
  now: z.string().optional().describe('Id of the task you yourself are on. Empty when you are on none.'),
  tasks: z
    .array(
      z.object({
        id: z.string().describe('Short and permanent, such as "login-fix". An existing id changes that task; fields you leave out stay as they are.'),
        title: z.string().optional().describe('Needed for a new task.'),
        status: z.enum(['working', 'waiting', 'stuck', 'done']).optional(),
        stages: stages.optional(),
        stage: z.string().optional().describe('The stage it is at now, by name.'),
        line: z.string().optional().describe('What is happening now, in one short line.'),
        about: z.string().optional().describe('What the task is and why, in one or two sentences.'),
        outside: z.string().optional().describe('A job Claude cannot see, what and where, as you have just checked. Empty when it has ended.'),
        stage_notes: z.record(z.string(), z.string()).optional().describe('A few words for a stage, by stage name.'),
      }),
    )
    .optional(),
  agents: z
    .array(z.object({ id: z.string(), task: z.string(), stage: z.string().optional() }))
    .optional()
    .describe('Puts running agents and commands on the task and stage they are on, by the ids you are told. Sends them nothing.'),
  remove_tasks: z.array(z.string()).optional().describe('Ids of tasks that are no longer wanted. Finished tasks are marked done, not removed.'),
  ask: z
    .array(
      z.object({
        id: z.string(),
        title: z.string().describe('The question.'),
        detail: z.string().optional().describe('What the owner needs to know to choose.'),
        options: z.array(z.string()).describe('2 to 4 short answers.'),
      }),
    )
    .optional(),
  clear_decisions: z.array(z.string()).optional().describe('Ids of decisions that are answered or no longer needed.'),
};

/** Where one agent or command is, as the main agent says. */
export interface AgentPlace {
  id: string;
  task: string;
  stage?: string;
}

/** What the tool needs from the server: this chat's board. */
export interface BoardAccess {
  read(): Board | null;
  /** Throws the reason when the update does not make sense. */
  update(update: BoardUpdate): Board;
  /** Put agents and commands on the tasks and stages they are on. Throws the reason when one does not fit. */
  assign(places: AgentPlace[]): void;
  /** Where the board and what is really running disagree. */
  differences(board: Board): string[];
}

/** Calls the hook let through and the tool has not handled yet. */
export class Approvals {
  private readonly ids = new Set<string>();

  approve(id: string): void {
    this.ids.add(id);
    // A call that is approved and then never made must not pile up.
    if (this.ids.size > 100) this.ids.delete(this.ids.values().next().value as string);
  }

  /** True once for an approved call. */
  take(id: unknown): boolean {
    return typeof id === 'string' && this.ids.delete(id);
  }
}

export function writeGuard(approvals: Approvals): HookCallback {
  return async (input) => {
    const call = input as { hook_event_name?: string; tool_name?: string; tool_use_id?: string; agent_id?: string };
    const main = call.tool_name === UPDATE && call.agent_id === undefined && typeof call.tool_use_id === 'string';
    if (main) approvals.approve(call.tool_use_id as string);
    return {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        // The main agent is never made to ask: the board is how it reports.
        permissionDecision: main ? 'allow' : 'deny',
        ...(main ? {} : { permissionDecisionReason: REFUSED }),
      },
    };
  };
}

type Answer = { content: Array<{ type: 'text'; text: string }>; isError?: boolean };
const say = (text: string, isError = false): Answer => ({ content: [{ type: 'text', text }], ...(isError ? { isError } : {}) });

export function handleUpdate(access: BoardAccess, approvals: Approvals, args: BoardUpdate & { agents?: AgentPlace[] }, extra: unknown): Answer {
  const callId = (extra as { _meta?: Record<string, unknown> } | undefined)?._meta?.['claudecode/toolUseId'];
  if (!approvals.take(callId)) return say(REFUSED, true);
  try {
    const { agents, ...update } = args;
    const held = access.read();
    // Only placing agents changes nothing on the board itself.
    const board = held && agents?.length && Object.values(update).every((v) => v === undefined) ? held : access.update(update);
    if (agents?.length) {
      try {
        access.assign(agents);
      } catch (err) {
        return say(`The board is saved, but not where the agents are: ${err instanceof Error ? err.message : String(err)}.`, true);
      }
    }
    const wrong = access.differences(board);
    return say(`Saved. ${summary(board)}.` + (wrong.length ? ` The board and what is really running disagree; put this right now:\n- ${wrong.join('\n- ')}` : ' It matches what is running.'));
  } catch (err) {
    return say(`Nothing was changed: ${err instanceof Error ? err.message : String(err)}.`, true);
  }
}

/** What the main agent needs to carry on; the change list is the phone's business. */
export function readout(board: Board | null, differences: string[] = []): string {
  if (!board) return 'The board is empty.';
  return JSON.stringify({
    note: board.note,
    now: board.now,
    ...(differences.length ? { disagrees_with_what_is_running: differences } : {}),
    updated: new Date(board.updatedAt).toISOString(),
    tasks: board.tasks.map((t) => ({
      id: t.id,
      title: t.title,
      status: t.status,
      stages: t.stages,
      stage: t.stages[t.stage],
      line: t.line,
      about: t.about,
      outside: t.outside,
      stage_notes: t.stageNotes,
    })),
    decisions: board.decisions.map((d) => ({ id: d.id, title: d.title, detail: d.detail, options: d.options, answer: d.answer })),
  });
}

/** Launch options that give one query its board. Made anew each time: a server serves one query. */
export function boardOptions(access: BoardAccess): Pick<Options, 'mcpServers' | 'hooks'> {
  const approvals = new Approvals();
  const server = createSdkMcpServer({
    name: BOARD_SERVER,
    version: '1.0.0',
    instructions: INSTRUCTIONS,
    // Behind tool search the main agent would have to think of looking for it.
    alwaysLoad: true,
    tools: [
      tool('update', "Change this chat's task board. Main agent only.", updateShape, async (args, extra) => handleUpdate(access, approvals, args, extra)),
      tool('read', "Read this chat's task board as it is now.", {}, async () => {
        const board = access.read();
        return say(readout(board, board ? access.differences(board) : []));
      }, {
        annotations: { readOnlyHint: true },
      }),
    ],
  });
  return {
    mcpServers: { [BOARD_SERVER]: server },
    hooks: {
      PreToolUse: [
        { matcher: UPDATE, hooks: [writeGuard(approvals)] },
        {
          matcher: `mcp__${BOARD_SERVER}__read`,
          hooks: [async () => ({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow' } })],
        },
      ],
    },
  };
}
