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

/** The Claude-style name and input for a Gemini tool call; unknown tools are left as they are. */
export function asClaudeTool(name: string, input: Input): { toolName: string; input: Input } {
  switch (name) {
    case 'run_command':
      return { toolName: 'Bash', input: withDefined({ command: pick(input, 'CommandLine', 'commandLine', 'command') ?? '', description: pick(input, 'toolSummary', 'ToolSummary', 'Description', 'description') }) };
    case 'read_file':
    case 'view_file':
    case 'view_file_outline':
      return { toolName: 'Read', input: withDefined({ file_path: pick(input, 'Path', 'AbsolutePath', 'path', 'TargetFile', 'File') ?? '' }) };
    case 'write_to_file':
    case 'write_file':
      return { toolName: 'Write', input: withDefined({ file_path: pick(input, 'TargetFile', 'Path', 'path') ?? '', content: pick(input, 'CodeContent', 'Content', 'content') }) };
    case 'replace_file_content':
    case 'multi_replace_file_content':
    case 'edit_file':
      return { toolName: 'Edit', input: withDefined({ file_path: pick(input, 'TargetFile', 'Path', 'path') ?? '', description: pick(input, 'Instruction', 'Description', 'toolSummary') }) };
    case 'grep_search':
      return { toolName: 'Grep', input: withDefined({ pattern: pick(input, 'Query', 'Pattern', 'query') ?? '', path: pick(input, 'SearchPath', 'SearchDirectory', 'Path') }) };
    case 'find_by_name':
      return { toolName: 'Glob', input: withDefined({ pattern: pick(input, 'Pattern', 'pattern') ?? '', path: pick(input, 'SearchDirectory', 'Path') }) };
    case 'list_dir':
      return { toolName: 'LS', input: withDefined({ path: pick(input, 'DirectoryPath', 'Path', 'path') ?? '' }) };
    case 'search_web':
      return { toolName: 'WebSearch', input: withDefined({ query: pick(input, 'query', 'Query') ?? '' }) };
    case 'read_url_content':
      return { toolName: 'WebFetch', input: withDefined({ url: pick(input, 'Url', 'url') ?? '' }) };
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
