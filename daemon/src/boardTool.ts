/**
 * The tool a Claude chat's main agent writes its task board with, and the lock
 * that keeps every subagent out.
 *
 * Claude says which agent makes a call only to the PreToolUse hook (`agent_id`,
 * absent for the main thread), not to the tool itself. So the hook decides,
 * and the tool writes only for a call the hook let through, by that call's own
 * id. Should the hook ever not run, fail or be skipped, nothing is written.
 */
import { createSdkMcpServer, tool, type HookCallback, type Options } from '@anthropic-ai/claude-agent-sdk';
import type { BoardUpdate } from './board.js';
import {
  BOARD_INSTRUCTIONS,
  BOARD_REFUSED,
  BOARD_SERVER,
  READ_TOOL_DESCRIPTION,
  UPDATE_TOOL_DESCRIPTION,
  applyBoardRead,
  applyBoardUpdate,
  readSchema,
  readout,
  say,
  updateShape,
  type AgentPlace,
  type BoardAccess,
  type BoardToolAnswer,
} from './boardMcp.js';

export { BOARD_SERVER, readout, type AgentPlace, type BoardAccess };

const UPDATE = `mcp__${BOARD_SERVER}__update`;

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
        ...(main ? {} : { permissionDecisionReason: BOARD_REFUSED }),
      },
    };
  };
}

export function handleUpdate(
  access: BoardAccess,
  approvals: Approvals,
  args: BoardUpdate & { agents?: AgentPlace[] },
  extra: unknown,
): BoardToolAnswer {
  const callId = (extra as { _meta?: Record<string, unknown> } | undefined)?._meta?.['claudecode/toolUseId'];
  if (!approvals.take(callId)) return say(BOARD_REFUSED, true);
  return applyBoardUpdate(access, args);
}

/** Launch options that give one query its board. Made anew each time: a server serves one query. */
export function boardOptions(access: BoardAccess): Pick<Options, 'mcpServers' | 'hooks'> {
  const approvals = new Approvals();
  const server = createSdkMcpServer({
    name: BOARD_SERVER,
    version: '1.0.0',
    instructions: BOARD_INSTRUCTIONS,
    // Behind tool search the main agent would have to think of looking for it.
    alwaysLoad: true,
    tools: [
      tool('update', UPDATE_TOOL_DESCRIPTION, updateShape, async (args, extra) => handleUpdate(access, approvals, args, extra)),
      tool('read', READ_TOOL_DESCRIPTION, readSchema.shape, async () => applyBoardRead(access), {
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
