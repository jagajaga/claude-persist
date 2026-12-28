/**
 * What the main agent and the owner say to each other, without the rest.
 *
 * The task board shows no chat, so a reply would go unseen there. A reply is
 * each completed Codex message or the final message of a turn. The newest are kept in a file
 * of their own: in a busy chat they are a handful among a hundred thousand
 * events, and finding them would mean reading the whole log.
 */
import fs from 'node:fs';
import type { PersistedEvent, TalkMessage, TalkReply } from '@claude-persist/shared';

export const MAX_REPLIES = 20;
const MAX_ASKED = 5;

export class Talk {
  replies: TalkReply[] = [];
  asked: TalkMessage[] = [];
  /** The newest event read, so one offered again is not counted again. */
  upTo = -1;
  private said: TalkMessage | null = null;

  /** Read one event. Says what changed, if anything did. */
  add({ seq, ts, event }: PersistedEvent, live = false): TalkReply | 'asked' | null {
    if (seq <= this.upTo) return null;
    this.upTo = seq;
    if (event.type === 'user_message') {
      this.asked = [...this.asked, { seq, at: ts, text: event.text }].slice(-MAX_ASKED);
      return 'asked';
    }
    if (event.type === 'assistant_text' && !event.agent && event.text.trim()) {
      this.said = { seq, at: ts, text: event.text };
      // Codex can answer several steered prompts without ending the turn.
      if (!live) return null;
    } else if (event.type !== 'result') return null;
    const said = this.said;
    this.said = null;
    if (!said) {
      // A turn that says nothing is how a command such as /compact ends. Anything else still waits.
      const waiting = this.asked.filter((m) => !m.text.trimStart().startsWith('/'));
      if (waiting.length === this.asked.length) return null;
      this.asked = waiting;
      return 'asked';
    }
    // A message that came after these words was not what they answered.
    const reply: TalkReply = { ...said, prompts: this.asked.filter((m) => m.seq < said.seq) };
    this.asked = this.asked.filter((m) => m.seq > said.seq);
    this.replies = [...this.replies, reply].slice(-MAX_REPLIES);
    return reply;
  }
}

/** Every chat's talk, each in its own file, read on first use. */
export class Talks {
  private readonly held = new Map<string, Talk>();

  constructor(
    private readonly fileFor: (sessionId: string) => string,
    /** The newest events in memory, oldest first: what happened since the file was written. */
    private readonly recent: (sessionId: string) => PersistedEvent[],
    private readonly log: (message: string) => void,
    private readonly live: (id: string) => boolean = () => false,
  ) {}

  get(sessionId: string, before = Infinity): Talk {
    let talk = this.held.get(sessionId);
    if (!talk) {
      talk = new Talk();
      try {
        const raw = JSON.parse(fs.readFileSync(this.fileFor(sessionId), 'utf8')) as Talk;
        if (Array.isArray(raw.replies) && Array.isArray(raw.asked) && typeof raw.upTo === 'number') {
          talk.replies = raw.replies;
          talk.asked = raw.asked;
          talk.upTo = raw.upTo;
        }
      } catch {
        // None yet, or not readable: the chat itself still has every word.
      }
      const live = this.live(sessionId);
      const recent = this.recent(sessionId);
      // Older versions saved later questions without saving the replies between them.
      // Replay only the unanswered tail, and only if we still have its first question.
      const first = talk.asked[0]?.seq;
      if (live && first !== undefined && first > (talk.replies.at(-1)?.seq ?? -1) && recent.some((e) => e.seq === first)) {
        talk.upTo = first - 1;
        talk.asked = [];
      }
      for (const event of recent) if (event.seq < before) talk.add(event, live);
      this.held.set(sessionId, talk);
    }
    return talk;
  }

  add(sessionId: string, event: PersistedEvent): TalkReply | 'asked' | null {
    // Read for the first time, the newest events already include this one.
    const talk = this.get(sessionId, event.seq);
    const change = talk.add(event, this.live(sessionId));
    if (change) this.save(sessionId, talk);
    return change;
  }

  /** Read again when next asked for: another version of the daemon has been writing it. */
  forget(sessionId: string): void {
    this.held.delete(sessionId);
  }

  remove(sessionId: string): void {
    this.held.delete(sessionId);
    fs.rmSync(this.fileFor(sessionId), { force: true });
  }

  private save(sessionId: string, talk: Talk): void {
    const file = this.fileFor(sessionId);
    try {
      fs.writeFileSync(`${file}.tmp`, JSON.stringify({ replies: talk.replies, asked: talk.asked, upTo: talk.upTo }), { mode: 0o600 });
      fs.renameSync(`${file}.tmp`, file);
    } catch (err) {
      // Never a reason to fail the event being recorded.
      this.log(`could not save the replies of ${sessionId}: ${String(err)}`);
    }
  }
}
