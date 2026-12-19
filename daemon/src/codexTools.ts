// Codex's thread items shown the way Claude's tool calls are.
//
// `codex app-server` reports what the agent does as typed thread items
// (commandExecution, fileChange, mcpToolCall, webSearch, collabAgentToolCall)
// rather than named tool calls. Every client draws a tool card from the name
// and input Claude's tools use, so each item is translated here, once, into
// Claude's name and argument names ("Bash" with `command`, "Edit" with
// `file_path`/`old_string`/`new_string`). Codex's own fields stay after
// Claude's (a card reads the first), as Gemini's do.

type Input = Record<string, unknown>;

/** One card for a thread item. A change to several files is one card per file, as Claude would have made several edits. */
export interface CodexShownTool {
  /** The item id, with `#<n>` for the second file of a change onwards. */
  id: string;
  toolName: string;
  input: Input;
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v : undefined;
}

function obj(v: unknown): Input | undefined {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Input) : undefined;
}

function arr(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}

function withDefined(o: Input): Input {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));
}

/** The first line of a text, cut short: what a card shows of a long prompt. */
export function headline(text: string | undefined): string | undefined {
  const line = text?.split('\n').find((l) => l.trim())?.trim();
  return line ? (line.length > 120 ? `${line.slice(0, 119)}…` : line) : undefined;
}

/** What a subagent is for, in a line: its prompt's first, without the board tag a prompt starts with. */
export function agentHeadline(prompt: string | undefined): string | undefined {
  return headline(prompt?.replace(/\[task:[^\]\n]*\]\s*/gi, ''));
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}\n… [truncated]` : text;
}

/** Claude's name and argument names first, Codex's own after. */
function as(toolName: string, claude: Input, own: Input): { toolName: string; input: Input } {
  return { toolName, input: { ...withDefined(claude), ...own } };
}

/** One hunk of a unified diff as the text before and after it. */
export interface DiffHunk {
  old_string: string;
  new_string: string;
}

/**
 * The hunks of a unified diff, each as what it replaced and with what.
 * Context lines go in both, so each pair is a replacement Claude's Edit card
 * can draw. File headers (`---`, `+++`, `diff`, `index`) are skipped.
 */
export function diffHunks(diff: string): DiffHunk[] {
  const hunks: DiffHunk[] = [];
  let oldLines: string[] | null = null;
  let newLines: string[] = [];
  const close = (): void => {
    if (oldLines) hunks.push({ old_string: oldLines.join('\n'), new_string: newLines.join('\n') });
    oldLines = null;
    newLines = [];
  };
  const lines = diff.replace(/\r\n/g, '\n').split('\n');
  if (lines[lines.length - 1] === '') lines.pop(); // the newline ending the last line
  for (const raw of lines) {
    if (raw.startsWith('@@')) {
      close();
      oldLines = [];
      continue;
    }
    if (oldLines === null) {
      // Before any hunk header: a headerless diff starts straight with lines.
      if (/^(diff |index |--- |\+\+\+ |new file|deleted file|similarity|rename )/.test(raw)) continue;
      if (!/^[ +-]/.test(raw)) continue;
      oldLines = [];
    }
    if (raw.startsWith('\\')) continue; // "\ No newline at end of file"
    const body = raw.slice(1);
    if (raw.startsWith('-')) oldLines.push(body);
    else if (raw.startsWith('+')) newLines.push(body);
    else {
      oldLines.push(body);
      newLines.push(body);
    }
  }
  close();
  return hunks.filter((h) => h.old_string !== h.new_string);
}

/** What a new file holds, from Codex's `add` change: the diff's added lines, or the text itself when it is not a diff. */
function addedContent(diff: string): string {
  const lines = diff.replace(/\r\n/g, '\n').split('\n');
  const body = lines.filter((l) => !/^(diff |index |--- |\+\+\+ |@@|new file)/.test(l));
  if (body.length && body.every((l) => l === '' || l.startsWith('+') || l.startsWith('\\'))) {
    return body.filter((l) => l.startsWith('+')).map((l) => l.slice(1)).join('\n');
  }
  return diff;
}

function changeKind(change: Input): string {
  return str(obj(change.kind)?.type) ?? str(change.kind) ?? 'update';
}

/** One file of a `fileChange` item as Claude's Write or Edit (MultiEdit for several hunks). */
export function fileChangeTool(change: Input): { toolName: string; input: Input } {
  const filePath = str(change.path) ?? '';
  const diff = typeof change.diff === 'string' ? change.diff : '';
  const kind = changeKind(change);
  const movePath = str(obj(change.kind)?.move_path);
  const own = withDefined({ diff, kind, move_path: movePath });
  if (kind === 'add') return as('Write', { file_path: filePath, content: addedContent(diff) }, own);
  const hunks = diffHunks(diff);
  if (kind === 'delete') {
    // Claude has no delete tool: drawn as an edit that removes everything.
    const removed = hunks.length ? hunks.map((h) => h.old_string).join('\n') : diff;
    return as('Edit', { file_path: filePath, old_string: removed, new_string: '' }, own);
  }
  if (hunks.length > 1) return as('MultiEdit', { file_path: filePath, edits: hunks }, own);
  return as('Edit', { file_path: filePath, old_string: hunks[0]?.old_string, new_string: hunks[0]?.new_string }, own);
}

/** A command as Claude would have made it: a lone read as Read, a lone search as Grep, a lone listing as LS, else Bash. */
export function commandTool(item: Input): { toolName: string; input: Input } {
  const command = str(item.command) ?? '';
  const own = withDefined({ cwd: str(item.cwd), commandActions: Array.isArray(item.commandActions) ? item.commandActions : undefined });
  const actions = arr(item.commandActions).map(obj).filter((a): a is Input => !!a);
  if (actions.length === 1) {
    const a = actions[0];
    if (a.type === 'read' && str(a.path)) return as('Read', { file_path: a.path }, { command, ...own });
    if (a.type === 'search' && str(a.query)) return as('Grep', { pattern: a.query, path: str(a.path) }, { command, ...own });
    if (a.type === 'listFiles') return as('LS', { path: str(a.path) ?? str(item.cwd) ?? '.' }, { command, ...own });
  }
  return as('Bash', { command, description: str(item.reason) }, own);
}

/** The cards for one thread item; empty for items that are not tool calls (messages, reasoning, compaction). */
export function codexItemTools(item: Input): CodexShownTool[] {
  const id = str(item.id);
  if (!id) return [];
  const one = (shown: { toolName: string; input: Input }): CodexShownTool[] => [{ id, ...shown }];
  switch (item.type) {
    case 'commandExecution':
      return one(commandTool(item));
    case 'fileChange': {
      const changes = arr(item.changes).map(obj).filter((c): c is Input => !!c);
      if (!changes.length) return one({ toolName: 'Edit', input: { file_path: '' } });
      return changes.map((c, i) => ({ id: i === 0 ? id : `${id}#${i}`, ...fileChangeTool(c) }));
    }
    case 'mcpToolCall': {
      const server = str(item.server);
      const tool = str(item.tool);
      const args = obj(item.arguments) ?? {};
      if (!server || !tool) return one({ toolName: tool ?? 'mcp', input: args });
      return one({ toolName: `mcp__${server}__${tool}`, input: args });
    }
    case 'dynamicToolCall': {
      const tool = str(item.tool) ?? 'tool';
      const ns = str(item.namespace);
      return one({ toolName: ns ? `${ns}__${tool}` : tool, input: obj(item.arguments) ?? {} });
    }
    case 'webSearch': {
      const action = obj(item.action);
      if (action?.type === 'openPage') return one(as('WebFetch', { url: str(action.url) ?? '' }, { query: item.query }));
      if (action?.type === 'findInPage') return one(as('WebFetch', { url: str(action.url) ?? '', prompt: str(action.pattern) }, {}));
      const queries = arr(action?.queries).filter((q): q is string => typeof q === 'string');
      return one(as('WebSearch', { query: str(item.query) ?? str(action?.query) ?? queries.join(' · ') }, {}));
    }
    case 'imageView':
      return one(as('Read', { file_path: str(item.path) ?? '' }, {}));
    case 'collabAgentToolCall': {
      const prompt = str(item.prompt);
      const receivers = arr(item.receiverThreadIds).filter((r): r is string => typeof r === 'string');
      const own = withDefined({ model: str(item.model), reasoningEffort: str(item.reasoningEffort), receiverThreadIds: receivers.length ? receivers : undefined });
      switch (item.tool) {
        case 'spawnAgent':
          return one(as('Agent', { description: agentHeadline(prompt) ?? 'Subagent', prompt }, own));
        case 'sendInput':
        case 'sendMessage':
        case 'followupTask':
        case 'resumeAgent':
          return one(as('SendMessage', { to: receivers[0], summary: headline(prompt), message: prompt }, own));
        case 'wait':
          return one(as('TaskOutput', { task_id: receivers.join(', ') || 'all agents' }, own));
        case 'closeAgent':
        case 'interruptAgent':
          return one(as('TaskStop', { task_id: receivers.join(', ') }, own));
        case 'listAgents':
          return one(as('ListAgents', {}, own));
        default:
          return one({ toolName: str(item.tool) ?? 'agent', input: own });
      }
    }
    case 'imageGeneration':
      return one(as('ImageGeneration', { prompt: str(item.revisedPrompt) }, {}));
    default:
      return [];
  }
}

function mcpResultText(result: Input | undefined): string | undefined {
  const parts: string[] = [];
  for (const c of arr(result?.content)) {
    const block = obj(c);
    if (block?.type === 'text' && typeof block.text === 'string') parts.push(block.text);
  }
  if (parts.length) return parts.join('\n');
  if (result?.structuredContent !== undefined && result.structuredContent !== null) return JSON.stringify(result.structuredContent);
  return undefined;
}

/** What a finished item produced, in a line or a screenful, and whether it failed. */
export function codexItemResult(item: Input, index = 0): { summary: string; isError: boolean } {
  const status = str(item.status);
  const failed = status === 'failed' || status === 'declined' || status === 'interrupted';
  switch (item.type) {
    case 'commandExecution': {
      const exit = typeof item.exitCode === 'number' ? item.exitCode : null;
      const output = typeof item.aggregatedOutput === 'string' ? item.aggregatedOutput.replace(/\r\n/g, '\n') : '';
      const isError = failed || (exit !== null && exit !== 0);
      if (status === 'declined') return { summary: 'Declined', isError: true };
      if (output.trim()) return { summary: clip(output, 1500), isError };
      return { summary: exit !== null && exit !== 0 ? `Exit code ${exit}` : isError ? 'Failed' : 'Done', isError };
    }
    case 'fileChange': {
      const change = obj(arr(item.changes)[index]);
      const p = str(change?.path) ?? 'a file';
      if (status === 'declined') return { summary: 'Declined', isError: true };
      if (failed) return { summary: `Could not change ${p}`, isError: true };
      const kind = change ? changeKind(change) : 'update';
      return { summary: kind === 'add' ? `Created ${p}` : kind === 'delete' ? `Deleted ${p}` : `Edited ${p}`, isError: false };
    }
    case 'mcpToolCall': {
      const error = str(obj(item.error)?.message);
      if (error) return { summary: clip(error, 1500), isError: true };
      return { summary: clip(mcpResultText(obj(item.result)) ?? (failed ? 'Failed' : 'Done'), 1500), isError: failed };
    }
    case 'dynamicToolCall': {
      const texts = arr(item.contentItems).map(obj).map((c) => (c?.type === 'inputText' ? str(c.text) : undefined)).filter(Boolean);
      return { summary: clip(texts.join('\n') || (item.success === false ? 'Failed' : 'Done'), 1500), isError: item.success === false || failed };
    }
    case 'webSearch': {
      // What it found, a line each, as Claude's search card lists its links.
      const found = arr(item.results)
        .map(obj)
        .map((r) => {
          const title = str(r?.title);
          const where = str(r?.url) ?? str(r?.domain);
          return title ? `- ${title}${where ? ` (${where})` : ''}` : undefined;
        })
        .filter(Boolean)
        .slice(0, 10);
      const action = obj(item.action);
      const what = str(item.query) ? `Searched: ${String(item.query)}` : str(action?.url) ? `Opened ${String(action!.url)}` : 'Done';
      return { summary: clip([what, ...found].join('\n'), 1500), isError: failed };
    }
    case 'collabAgentToolCall': {
      if (item.tool === 'spawnAgent' && status === 'completed') {
        // As Claude's card says of an agent it set going: launched, and how to reach it.
        const ids = arr(item.receiverThreadIds).filter((r): r is string => typeof r === 'string');
        return { summary: `Async agent launched successfully.${ids.length ? `\nagentId: ${ids.join(', ')}` : ''}`, isError: false };
      }
      const states = obj(item.agentsStates) ?? {};
      const lines = Object.values(states)
        .map(obj)
        .map((s) => [str(s?.status), str(s?.message)].filter(Boolean).join(': '))
        .filter(Boolean);
      return { summary: clip(lines.join('\n') || (failed ? 'Failed' : 'Done'), 1500), isError: status === 'failed' };
    }
    default:
      return { summary: failed ? 'Failed' : 'Done', isError: failed };
  }
}

/** Codex's plan (`turn/plan/updated`) as Claude's TodoWrite list. */
export function planAsTodos(plan: unknown[], explanation?: string | null): Input {
  const todos = plan
    .map(obj)
    .filter((s): s is Input => !!s && typeof s.step === 'string')
    .map((s) => ({
      content: s.step as string,
      status: s.status === 'inProgress' ? 'in_progress' : s.status === 'completed' ? 'completed' : 'pending',
      activeForm: s.step as string,
    }));
  return { todos, ...(explanation ? { explanation } : {}) };
}
