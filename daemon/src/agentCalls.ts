/**
 * The call that first created an agent, from the note Claude keeps beside the
 * agent's own transcript.
 *
 * Every event of an agent is labelled with that call for as long as it lives.
 * Nothing in the stream says so once it has been resumed: the start of a
 * resumed agent names the message that resumed it. After a restart every
 * agent is a resumed one, so without this none of their events can be found.
 */
import fs from 'node:fs';
import path from 'node:path';

/** @param transcripts The conversation's own transcript, in each account that has a copy. */
export function originalCall(transcripts: string[], agentId: string): string | undefined {
  if (!/^[A-Za-z0-9_-]+$/.test(agentId)) return undefined; // it becomes part of a path
  for (const transcript of transcripts) {
    const note = path.join(transcript.replace(/\.jsonl$/, ''), 'subagents', `agent-${agentId}.meta.json`);
    try {
      const call = (JSON.parse(fs.readFileSync(note, 'utf8')) as { toolUseId?: unknown }).toolUseId;
      if (typeof call === 'string' && call) return call;
    } catch {
      // Not in this account, or not written yet: a new agent's own start names its call.
    }
  }
  return undefined;
}
