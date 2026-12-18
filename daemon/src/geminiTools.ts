// Gemini's tool calls shown the way Claude's are.
//
// Antigravity names its tools its own way (`run_command`, `read_file`,
// `call_mcp_tool`) with its own argument names (`CommandLine`, `Path`). Every
// client draws a tool card from the name and input Claude's tools use, so a
// Gemini chat showed raw names and long argument dumps where a Claude chat
// showed "Bash ls -la". Translating here, once, makes every client draw both
// the same way.

type Input = Record<string, unknown>;

function pick(input: Input, ...keys: string[]): string | undefined {
  for (const k of keys) {
    const v = input[k];
    if (typeof v === 'string' && v.trim()) return v;
  }
  return undefined;
}

function withDefined(o: Record<string, unknown>): Input {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));
}

/** The first line of a text, cut short: what a card shows of a long message. */
function headline(text: string | undefined): string | undefined {
  const line = text?.split('\n').find((l) => l.trim())?.trim();
  return line ? (line.length > 120 ? `${line.slice(0, 119)}…` : line) : undefined;
}

/**
 * The Claude-style name and input for a Gemini tool call; unknown tools are
 * left as they are. Claude's argument names come first (a card reads the
 * first), and Antigravity's own stay after them: the apps draw an edit's diff
 * from its ReplacementChunks, which Claude has no name for.
 */
export function asClaudeTool(name: string, input: Input): { toolName: string; input: Input } {
  const as = (toolName: string, claude: Record<string, unknown>) => ({ toolName, input: { ...withDefined(claude), ...input } });
  switch (name) {
    case 'run_command':
      return as('Bash', { command: pick(input, 'CommandLine', 'commandLine', 'command') ?? '', description: pick(input, 'toolSummary', 'ToolSummary', 'Description', 'description') });
    case 'read_file':
    case 'view_file':
    case 'view_file_outline':
      return as('Read', { file_path: pick(input, 'Path', 'AbsolutePath', 'path', 'TargetFile', 'File') ?? '' });
    case 'write_to_file':
    case 'write_file':
      return as('Write', { file_path: pick(input, 'TargetFile', 'Path', 'path') ?? '', content: pick(input, 'CodeContent', 'Content', 'content') });
    case 'replace_file_content':
    case 'edit_file':
      return as('Edit', { file_path: pick(input, 'TargetFile', 'Path', 'path') ?? '' });
    case 'multi_replace_file_content':
      return as('MultiEdit', { file_path: pick(input, 'TargetFile', 'Path', 'path') ?? '' });
    case 'grep_search':
      return as('Grep', { pattern: pick(input, 'Query', 'Pattern', 'query') ?? '', path: pick(input, 'SearchPath', 'SearchDirectory', 'Path') });
    case 'find_by_name':
      return as('Glob', { pattern: pick(input, 'Pattern', 'pattern') ?? '', path: pick(input, 'SearchDirectory', 'Path') });
    case 'list_dir':
      return as('LS', { path: pick(input, 'DirectoryPath', 'Path', 'path') ?? '' });
    case 'search_web':
      return as('WebSearch', { query: pick(input, 'query', 'Query') ?? '' });
    case 'read_url_content':
      return as('WebFetch', { url: pick(input, 'Url', 'url') ?? '' });
    case 'invoke_subagent': {
      const list = (Array.isArray(input.Subagents) ? input.Subagents : Array.isArray(input.subagents) ? input.subagents : []) as Input[];
      const names = list.map((e) => pick(e ?? {}, 'Description', 'description', 'Title', 'Name', 'Role') ?? headline(pick(e ?? {}, 'Prompt', 'prompt'))).filter(Boolean);
      const prompt = pick(input, 'Prompt', 'prompt', 'Task', 'task');
      const description = names.length > 0 ? names.join(' · ') : pick(input, 'Description', 'description', 'Name', 'Role') ?? headline(prompt) ?? 'Subagent';
      return as('Agent', { description, prompt });
    }
    case 'send_message': {
      const message = pick(input, 'Message', 'message');
      return as('SendMessage', { to: pick(input, 'Recipient', 'To', 'to', 'SubagentId', 'AgentId', 'Name'), summary: headline(message), message });
    }
    case 'manage_task': {
      const action = pick(input, 'Action', 'action')?.toLowerCase();
      const id = pick(input, 'TaskId', 'taskId', 'Id');
      if (action === 'kill') return as('TaskStop', { task_id: id });
      return as('TaskOutput', { task_id: id ?? (action === 'list' ? 'all tasks' : undefined), action });
    }
    case 'manage_subagents':
      return as('ListAgents', { action: pick(input, 'Action', 'action') });
    case 'enter_plan_mode':
      return as('EnterPlanMode', {});
    case 'exit_plan_mode':
      return as('ExitPlanMode', { plan: pick(input, 'Plan', 'plan') });
    case 'call_mcp_tool': {
      const server = pick(input, 'ServerName', 'serverName');
      const tool = pick(input, 'ToolName', 'toolName');
      if (!server || !tool) return { toolName: name, input };
      const args = input.Arguments ?? input.arguments;
      return { toolName: `mcp__${server}__${tool}`, input: args && typeof args === 'object' ? (args as Input) : {} };
    }
    default:
      return { toolName: name, input };
  }
}
