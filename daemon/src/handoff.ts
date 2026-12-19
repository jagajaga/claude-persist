// What an engine taking over a chat is told about the part it did not see.
//
// Each engine keeps its own native conversation, so when a chat moves from
// Claude to Gemini (or back) the one taking over knows nothing of the turns
// that ran on the other. Its next message carries a compact account of them:
// what the person asked, what was answered, which tools ran. Newest kept,
// since the most recent work is what the next message is about.
import type { ChatEvent, Engine, PersistedEvent } from '@claude-persist/shared';

/** Upper bound on the account, in characters (about 3k tokens). */
export const HANDOFF_MAX_CHARS = 12_000;
/** Any one message is cut to this, so one long answer cannot crowd out the rest. */
const PER_MESSAGE_CHARS = 2_000;

export const ENGINE_NAMES: Record<Engine, string> = { claude: 'Claude', gemini: 'Gemini', codex: 'Codex' };

function oneMessage(text: string): string {
  const t = text.trim();
  return t.length > PER_MESSAGE_CHARS ? `${t.slice(0, PER_MESSAGE_CHARS)} …[cut]` : t;
}

/** The lines of the account, oldest first, from main-thread events. */
export function handoffLines(events: ChatEvent[]): string[] {
  const lines: string[] = [];
  let tools: string[] = [];
  const flushTools = (): void => {
    if (!tools.length) return;
    lines.push(`(tools used: ${tools.join(', ')})`);
    tools = [];
  };
  for (const e of events) {
    if ('agent' in e && e.agent) continue; // a subagent's work, already summed up in its result
    if (e.type === 'user_message') {
      flushTools();
      if (e.text.trim()) lines.push(`User: ${oneMessage(e.text)}`);
    } else if (e.type === 'assistant_text') {
      flushTools();
      lines.push(`Assistant: ${oneMessage(e.text)}`);
    } else if (e.type === 'tool_use') {
      if (tools[tools.length - 1] !== e.toolName) tools.push(e.toolName);
    }
  }
  flushTools();
  return lines;
}

/**
 * The text put in front of the next message, or null when there is nothing
 * the engine has not seen.
 */
export function buildHandoff(
  events: PersistedEvent[],
  to: Engine,
  maxChars = HANDOFF_MAX_CHARS,
  kind: 'switch' | 'fresh' = 'switch',
  /** The engine that ran the part `to` missed; absent: the other of Claude and Gemini, as before Codex. */
  from?: Engine,
): string | null {
  const lines = handoffLines(events.map((e) => e.event));
  if (!lines.length) return null;
  const kept: string[] = [];
  let total = 0;
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (total + line.length + 1 > maxChars) break;
    kept.unshift(line);
    total += line.length + 1;
  }
  if (!kept.length) kept.push(lines[lines.length - 1].slice(-maxChars));
  const other = ENGINE_NAMES[from && from !== to ? from : to === 'claude' ? 'gemini' : 'claude'];
  const cut = kept.length < lines.length ? '(earlier messages omitted)\n' : '';
  const intro =
    kind === 'fresh'
      ? `[Context from this chat: you are continuing it in a new session and did not see what came before. ` +
        `What happened so far, oldest first:]`
      : `[Context from this chat: part of it ran on another assistant (${other}) that you did not see. ` +
        `What happened since you last took part, oldest first:]`;
  return (
    `${intro}\n${cut}${kept.join('\n')}\n` +
    `[End of context. The person's new message follows.]\n\n`
  );
}
