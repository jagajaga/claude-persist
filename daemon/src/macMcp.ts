/**
 * The tools a chat uses the owner's Mac with, the same for every engine:
 * their schemas, and the loopback MCP endpoint Codex and Gemini reach them
 * by. Claude gets them in-process (macTool.ts). What they do is MacBridge's.
 */
import type http from 'node:http';
import { z } from 'zod';
import { formatZodIssues, isLoopbackRequest } from './boardMcp.js';
import type { MacResult } from './macBridge.js';
import { DEFAULT_PROTOCOL_VERSION, sendJson, serveMcpHttp, type JsonRpcDispatchResult } from './mcpHttp.js';

export const MAC_SERVER = 'mac';

export const MAC_INSTRUCTIONS = `The owner's own Mac: its files, its commands and the devices plugged into it. This chat runs on a server; your usual file and command tools act on the server, and only these act on the Mac.
- Use them when the owner means their Mac, a file on it, or a device plugged into it. Paths are the Mac's; ~ is the owner's home there.
- The first use in a chat, and commands and changes, are asked of the owner on the Mac. A refusal is their decision: say what you needed and stop, never look for a way round it.
- A call that takes long answers with an id: call "wait" with it. Do not send the same thing again.
- For USB, start with "devices", then use the Mac's own programs with "run", such as adb, esptool, libimobiledevice or diskutil. Read a serial port for a set time, or start its console with input: true and use "send" and "wait".
- MCP servers set up on the Mac are used through "mcp_tools" and "mcp_call".
- It is a personal computer. Read what the task needs, not more, and never erase or reformat a drive unless the owner asked for exactly that.`;

const macPath = z.string().min(1).describe('A path on the Mac. ~ is the home folder.');
const id = z.string().describe('The id the earlier call answered with.');

export const MAC_TOOLS = {
  devices: {
    description: "What is plugged into the owner's Mac: USB devices, serial ports and drives. Also the Mac's name and macOS version.",
    shape: {},
    readOnly: true,
  },
  list: { description: "List a folder on the owner's Mac.", shape: { path: macPath }, readOnly: true },
  read: {
    description: "Read a text file, or see a picture, on the owner's Mac.",
    shape: {
      path: macPath,
      offset: z.number().int().min(1).optional().describe('First line to read, from 1.'),
      limit: z.number().int().min(1).max(5000).optional().describe('How many lines; 2000 unless given.'),
    },
    readOnly: true,
  },
  search: {
    description: "Find files on the owner's Mac by name, by the text in them, or both.",
    shape: {
      path: macPath.describe('The folder to search in.'),
      name: z.string().optional().describe('A file name pattern, such as *.pdf.'),
      text: z.string().optional().describe('Text the file has, exactly as written.'),
    },
    readOnly: true,
  },
  write: { description: "Write a whole text file on the owner's Mac.", shape: { path: macPath, content: z.string() }, readOnly: false },
  edit: {
    description: "Replace one piece of text in a file on the owner's Mac. It must be there exactly once.",
    shape: { path: macPath, old_text: z.string().min(1), new_text: z.string() },
    readOnly: false,
  },
  run: {
    description: "Run a command on the owner's Mac, in zsh as the owner, with no terminal. This is how USB devices are used.",
    shape: {
      command: z.string().min(1),
      why: z.string().describe('What it is for, in one short plain sentence. The owner reads it when asked.'),
      folder: macPath.optional().describe('Where to run it; the home folder unless given.'),
      input: z.boolean().optional().describe('Keep its input open, to talk to it with "send": a serial console, a debugger.'),
      timeout_seconds: z.number().int().min(1).max(86_400).optional().describe('Ended after this long; 600 unless given.'),
    },
    readOnly: false,
  },
  send: {
    description: 'Type into a command started with input: true. A line needs its newline (\\n). Then "wait" shows what it answered.',
    shape: { id, text: z.string() },
    readOnly: false,
  },
  wait: {
    description: 'Wait for something still going on the Mac, and see its output so far.',
    shape: { id, seconds: z.number().min(0).optional().describe('At most this long; up to 45.') },
    readOnly: true,
  },
  stop: { description: 'End something still going on the Mac.', shape: { id }, readOnly: false },
  mcp_tools: {
    description: "The MCP servers set up on the owner's Mac (in Claude, Cursor or VS Code there). With a server's name: its tools and what they take.",
    shape: { server: z.string().optional() },
    readOnly: true,
  },
  mcp_call: {
    description: "Call a tool of an MCP server on the owner's Mac. See mcp_tools first.",
    shape: { server: z.string(), tool: z.string(), arguments: z.record(z.string(), z.unknown()).optional() },
    readOnly: false,
  },
  copy_to_server: {
    description: "Copy a file of any kind from the owner's Mac to this server. Answers with its path here.",
    shape: { path: macPath },
    readOnly: true,
  },
  copy_to_mac: {
    description: "Copy a file of any kind from this server to the owner's Mac.",
    shape: { server_path: z.string().startsWith('/').describe('An absolute path on this server.'), path: macPath.describe('Where to put it on the Mac: a full file path.') },
    readOnly: false,
  },
} as const;

export type MacToolName = keyof typeof MAC_TOOLS;

/**
 * Whether the chat lets a Mac tool through without asking in the chat as
 * well: the Mac asks, and only its answer counts. In plan mode nothing may
 * change, so there only looking goes through. Null for any other tool.
 */
export function macAllows(toolName: string, mode: string | undefined): boolean | null {
  const name = /^mcp__?mac__?(.+)$/.exec(toolName)?.[1];
  if (!name || !Object.hasOwn(MAC_TOOLS, name)) return null;
  return mode !== 'plan' || MAC_TOOLS[name as MacToolName].readOnly;
}

/** Uses the Mac for one chat. */
export type MacUse = (tool: MacToolName, args: Record<string, unknown>, signal?: AbortSignal) => Promise<MacResult>;

type Content = { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string };
export function macAnswer(result: MacResult): { content: Content[]; isError?: boolean } {
  return {
    content: [
      ...(result.text || !result.image ? [{ type: 'text' as const, text: result.text || '(nothing)' }] : []),
      ...(result.image ? [{ type: 'image' as const, data: result.image.data, mimeType: result.image.mimeType }] : []),
    ],
    ...(result.isError ? { isError: true } : {}),
  };
}

const TOOL_LIST = Object.entries(MAC_TOOLS).map(([name, t]) => ({
  name,
  description: t.description,
  inputSchema: z.toJSONSchema(z.object(t.shape)),
  annotations: { readOnlyHint: t.readOnly },
}));

export async function dispatchMacMessage(use: MacUse, raw: unknown, mcpSessionId: string): Promise<JsonRpcDispatchResult> {
  const msg = (raw && typeof raw === 'object' ? raw : {}) as { id?: unknown; method?: unknown; params?: Record<string, unknown> };
  const id = typeof msg.id === 'string' || typeof msg.id === 'number' ? msg.id : undefined;
  if (id === undefined) return {};
  const ok = (result: unknown): JsonRpcDispatchResult => ({ response: { jsonrpc: '2.0', id, result } });
  const params = msg.params && typeof msg.params === 'object' ? msg.params : {};
  switch (msg.method) {
    case 'initialize':
      return {
        sessionId: mcpSessionId,
        ...ok({
          protocolVersion: typeof params.protocolVersion === 'string' && params.protocolVersion ? params.protocolVersion : DEFAULT_PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: { name: MAC_SERVER, version: '1.0.0' },
          instructions: MAC_INSTRUCTIONS,
        }),
      };
    case 'ping':
      return ok({});
    case 'tools/list':
      return ok({ tools: TOOL_LIST });
    case 'tools/call': {
      const name = String(params.name);
      if (!Object.hasOwn(MAC_TOOLS, name)) return { response: { jsonrpc: '2.0', id, error: { code: -32602, message: `Unknown tool: ${name}` } } };
      const parsed = z.object(MAC_TOOLS[name as MacToolName].shape).safeParse(params.arguments ?? {});
      if (!parsed.success) return ok(macAnswer({ text: `Invalid arguments: ${formatZodIssues(parsed.error)}.`, isError: true }));
      return ok(macAnswer(await use(name as MacToolName, parsed.data)));
    }
    default:
      return { response: { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${String(msg.method)}` } } };
  }
}

const PREFIX = '/mcp/mac/';

/** Serves `/mcp/mac/:sessionId`, to this machine only. True when the URL was its own. */
export function handleMacMcpRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: string,
  useFor: (sessionId: string) => MacUse | null,
  maxPayloadBytes: number,
): boolean {
  if (!url.startsWith(PREFIX)) return false;
  if (!isLoopbackRequest(req)) {
    sendJson(res, 403, { error: 'Forbidden' });
    return true;
  }
  let sessionId = '';
  try {
    sessionId = decodeURIComponent(url.slice(PREFIX.length));
  } catch {
    // stays empty: an unknown chat
  }
  const use = sessionId ? useFor(sessionId) : null;
  if (!use) {
    sendJson(res, 404, { error: 'Unknown session' });
    return true;
  }
  serveMcpHttp(req, res, maxPayloadBytes, (message) => dispatchMacMessage(use, message, `${sessionId}-mac`));
  return true;
}
