/** The Mac's tools for a Claude chat, in-process. */
import { createSdkMcpServer, tool, type HookCallback, type Options } from '@anthropic-ai/claude-agent-sdk';
import { MAC_INSTRUCTIONS, MAC_SERVER, MAC_TOOLS, macAllows, macAnswer, type MacToolName, type MacUse } from './macMcp.js';

/** Not asked about in the chat as well (see macAllows). */
export const macPermission: HookCallback = async (input) => {
  const call = input as { tool_name?: string; permission_mode?: string };
  if (!macAllows(call.tool_name ?? '', call.permission_mode)) return {};
  return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow' } };
};

/** Launch options that give one query the Mac. Made anew each time: a server serves one query. */
export function macOptions(use: MacUse): Required<Pick<Options, 'mcpServers' | 'hooks'>> {
  return {
    mcpServers: {
      [MAC_SERVER]: createSdkMcpServer({
        name: MAC_SERVER,
        version: '1.0.0',
        instructions: MAC_INSTRUCTIONS,
        tools: (Object.keys(MAC_TOOLS) as MacToolName[]).map((name) =>
          tool(
            name,
            MAC_TOOLS[name].description,
            MAC_TOOLS[name].shape,
            async (args, extra) => macAnswer(await use(name, args as Record<string, unknown>, (extra as { signal?: AbortSignal } | undefined)?.signal)),
            { annotations: { readOnlyHint: MAC_TOOLS[name].readOnly } },
          ),
        ),
      }),
    },
    hooks: { PreToolUse: [{ matcher: `mcp__${MAC_SERVER}__.*`, hooks: [macPermission] }] },
  };
}
