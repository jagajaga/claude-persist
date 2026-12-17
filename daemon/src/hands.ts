/**
 * The owner's assistant (Suslik) working through Claude Persist.
 *
 * It may look at chats and ask for work; only the owner starts it. A job it
 * asks for is a chat holding nothing but a question card, and the card is the
 * one way past: no method here presses it, answers a permission or a decision,
 * or deletes anything. Once started, the job is the assistant's to guide.
 * Writing into a chat it did not start takes a card each time.
 */
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { Board, PermissionMode, PersistedEvent, SessionStatus, TalkMessage, TalkReply } from '@claude-persist/shared';

export const START = 'Start';
export const START_FREELY = 'Start without permission questions';
export const DONT_START = "Don't start";
export const SEND = 'Send';
export const DONT_SEND = "Don't send";

/** All of it is shown on the card, so it stays something a person can read there. */
export const MAX_TASK_CHARS = 6000;
export const MAX_OPEN_ASKS = 5;
const MAX_KEPT = 200;
const MAX_NEWS = 200;

export interface Question {
  question: string;
  header: string;
  options: Array<{ label: string; description?: string }>;
}

export interface ChatView {
  id: string;
  title: string;
  folder: string;
  lastActivityAt: number;
  status: SessionStatus;
  /** In a turn, or with agents still at work. */
  busy: boolean;
  /** Epoch ms when a turn held back by a limit is tried again. */
  retryAt: number | null;
  /** Cards waiting for the owner. */
  waiting: Array<{ requestId: string; text: string }>;
}

/** What the rest of the server does for this. */
export interface HandsHost {
  chats(): ChatView[];
  chat(id: string): ChatView | null;
  create(folder: string, title: string): string;
  /** Show a card (or, with `raise` false, listen again to one already shown). */
  ask(chatId: string, requestId: string, question: Question, settle: (allow: boolean, answer?: string) => void, raise: boolean): void;
  /** Close a card that is no longer wanted. */
  withdraw(chatId: string, requestId: string): void;
  send(chatId: string, text: string): void;
  stop(chatId: string): void;
  setMode(chatId: string, mode: PermissionMode): void;
  talk(chatId: string): { replies: TalkReply[]; asked: TalkMessage[] };
  board(chatId: string): Board | null;
  isFolder(folder: string): boolean;
}

type AskState = 'waiting' | 'yes' | 'no';

/** One card: a job to start, or a message for a chat that is not the assistant's. */
interface Ask {
  id: string;
  kind: 'job' | 'message';
  chatId: string;
  title: string;
  text: string;
  state: AskState;
  at: number;
  /** What the owner wrote instead of pressing a button. */
  words?: string;
  withdrawn?: boolean;
}

export interface NewsItem {
  n: number;
  at: number;
  chat: string;
  title: string;
  what: 'finished' | 'stuck' | 'needs the owner';
  text: string;
}

interface Saved {
  asks: Ask[];
  news: NewsItem[];
  lastNews: number;
}

/** Characters that could make the card read differently from what would be sent. */
export function plain(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}]/gu, (c) => (c === '\n' || c === '\t' ? c : ''));
}

export type JobState = 'waiting for the owner to start it' | 'not started' | 'running' | 'waiting for a limit to reset' | 'needs the owner' | 'stuck' | 'finished' | 'deleted';

export class Hands {
  private saved: Saved = { asks: [], news: [], lastNews: 0 };
  /** Jobs whose turn gave its result, until the chat comes to rest. */
  private readonly ended = new Set<string>();
  /** Jobs where the owner wrote last. */
  private readonly ownersTurn = new Set<string>();

  constructor(
    private readonly file: string,
    private readonly host: HandsHost,
    readonly name: string,
    private readonly log: (message: string) => void = () => undefined,
  ) {
    let raw: string | null = null;
    try {
      raw = fs.readFileSync(file, 'utf8');
    } catch {
      // Nothing asked yet.
    }
    if (raw !== null) {
      try {
        const read = JSON.parse(raw) as Saved;
        if (!Array.isArray(read.asks) || !Array.isArray(read.news) || typeof read.lastNews !== 'number') throw new Error('not a list of jobs');
        this.saved = read;
      } catch (err) {
        // Forgetting which chats are its own only means it has to ask again.
        this.log(`${this.name}'s jobs could not be read: ${String(err)}`);
      }
    }
  }

  /** After a restart: the cards still in the chats are listened to again. */
  restore(): void {
    for (const ask of this.saved.asks) {
      if (ask.state !== 'waiting') continue;
      if (!this.host.chat(ask.chatId)) {
        ask.state = 'no';
        continue;
      }
      try {
        this.card(ask, false);
      } catch (err) {
        this.log(`could not restore ${this.name}'s card in ${ask.chatId}: ${String(err)}`);
      }
    }
    this.save();
  }

  /** Is this a job of the assistant's that the owner has started? */
  owns(chatId: string): boolean {
    return this.saved.asks.some((a) => a.kind === 'job' && a.chatId === chatId && a.state === 'yes');
  }

  private jobOf(chatId: string): Ask | undefined {
    return this.saved.asks.find((a) => a.kind === 'job' && a.chatId === chatId);
  }

  chats(): Array<ChatView & { mine: boolean }> {
    return this.host.chats().map((c) => ({ ...c, mine: !!this.jobOf(c.id) }));
  }

  askToStart(input: { title: string; folder: string; task: string }): { chatId: string; already: boolean } {
    const title = plain(input.title).replace(/\s+/g, ' ').trim().slice(0, 80);
    const task = this.readable(input.task, 'task');
    if (!title) throw new Error('the job needs a title');
    const folder = path.normalize(input.folder);
    if (!path.isAbsolute(folder) || folder !== plain(folder).replace(/\n/g, '')) throw new Error('the folder must be a full path, such as one list_chats shows');
    if (!this.host.isFolder(folder)) throw new Error(`there is no folder ${folder} on this server`);
    const text = `Folder: ${folder}\n\n${task}`;
    const same = this.open().find((a) => a.kind === 'job' && a.text === text);
    if (same) return { chatId: same.chatId, already: true };
    this.roomForAnother();
    const chatId = this.host.create(folder, title);
    this.add({ id: randomUUID(), kind: 'job', chatId, title, text, state: 'waiting', at: Date.now() });
    return { chatId, already: false };
  }

  /** 'sent', or 'asked' when the owner has to allow it first. */
  message(chatId: string, text: string): 'sent' | 'asked' {
    const chat = this.host.chat(chatId);
    if (!chat) throw new Error('there is no such chat');
    const words = this.readable(text, 'message');
    const job = this.jobOf(chatId);
    if (job?.state === 'waiting') throw new Error('the owner has not started this job yet. To change it, stop it and ask for a new one');
    if (job?.state === 'no') throw new Error('the owner did not start this job. Ask for a new one if it is still wanted');
    if (job) {
      this.host.send(chatId, this.signed(words));
      return 'sent';
    }
    if (this.open().some((a) => a.chatId === chatId && a.text === words)) return 'asked';
    this.roomForAnother();
    this.add({ id: randomUUID(), kind: 'message', chatId, title: chat.title, text: words, state: 'waiting', at: Date.now() });
    return 'asked';
  }

  /** Only a job of its own: what the owner started himself is his to stop. */
  stop(chatId: string): 'stopped' | 'withdrawn' {
    const job = this.jobOf(chatId);
    if (!job || !this.host.chat(chatId)) throw new Error(`only a job ${this.name} asked for can be stopped`);
    if (job.state === 'no') throw new Error('this job never started');
    if (job.state === 'yes') {
      this.host.stop(chatId);
      return 'stopped';
    }
    job.withdrawn = true;
    this.host.withdraw(chatId, job.id);
    return 'withdrawn';
  }

  state(chatId: string): { state: JobState; detail?: string } {
    const chat = this.host.chat(chatId);
    if (!chat) return { state: 'deleted' };
    const job = this.jobOf(chatId);
    if (job?.state === 'waiting') return { state: 'waiting for the owner to start it' };
    if (job?.state === 'no') {
      return { state: 'not started', detail: job.withdrawn ? `${this.name} withdrew it.` : job.words ? `The owner wrote: ${job.words}` : 'The owner said no.' };
    }
    const asks = new Set(this.open().map((a) => a.id));
    const cards = chat.waiting.filter((w) => !asks.has(w.requestId)).map((w) => w.text);
    const decisions = (this.host.board(chatId)?.decisions ?? []).filter((d) => !d.answer).map((d) => d.title);
    // A card left over from a turn that was stopped holds nothing up.
    if (cards.length && chat.busy) return { state: 'needs the owner', detail: cards.join('\n') };
    if (chat.retryAt !== null) return { state: 'waiting for a limit to reset', detail: `Tried again at ${new Date(chat.retryAt).toISOString()}` };
    if (chat.busy) return { state: 'running' };
    if (decisions.length) return { state: 'needs the owner', detail: decisions.join('\n') };
    if (chat.status === 'error') return { state: 'stuck' };
    return { state: 'finished' };
  }

  read(chatId: string): { chat: ChatView; state: JobState; detail?: string; replies: TalkReply[]; asked: TalkMessage[]; board: Board | null } {
    const chat = this.host.chat(chatId);
    if (!chat) throw new Error('there is no such chat');
    return { chat, ...this.state(chatId), ...this.host.talk(chatId), board: this.host.board(chatId) };
  }

  /** Resolves when the chat stops working or needs the owner, or the time is up. */
  async wait(chatId: string, ms: number, everyMs = 500): Promise<{ state: JobState; detail?: string }> {
    const until = Date.now() + ms;
    for (;;) {
      const now = this.state(chatId);
      const going = now.state === 'running' || now.state === 'waiting for the owner to start it' || now.state === 'waiting for a limit to reset';
      if (!going || Date.now() >= until) return now;
      await new Promise((resolve) => setTimeout(resolve, Math.min(everyMs, Math.max(1, until - Date.now()))));
    }
  }

  /** What happened in its jobs after number `after`; without it, only where the count stands. */
  news(after?: number): { last: number; items: NewsItem[] } {
    return { last: this.saved.lastNews, items: after === undefined ? [] : this.saved.news.filter((i) => i.n > after) };
  }

  /** Every event of every chat passes here: what its jobs come to is kept as news. */
  onEvent(chatId: string, { event }: PersistedEvent): void {
    if (!this.owns(chatId)) return;
    if (event.type === 'user_message') {
      // Where the owner has taken over he sees the answers himself.
      if (event.text.startsWith(this.signed(''))) this.ownersTurn.delete(chatId);
      else this.ownersTurn.add(chatId);
    } else if (event.type === 'result') {
      this.ended.add(chatId);
    } else if (event.type === 'status' && event.status === 'error') {
      this.tell(chatId, 'stuck', event.detail ?? '');
    } else if (event.type === 'status' && event.status === 'idle' && this.ended.has(chatId)) {
      const chat = this.host.chat(chatId);
      // Agents still at work bring the main agent back, and a limit its turn: not the end yet.
      if (!chat || chat.busy) return;
      this.ended.delete(chatId);
      if (chat.retryAt === null) this.tell(chatId, 'finished', this.host.talk(chatId).replies.at(-1)?.text ?? '');
    } else if (event.type === 'question_request' && !this.saved.asks.some((a) => a.id === event.requestId)) {
      this.tell(chatId, 'needs the owner', event.questions[0]?.question ?? '');
    } else if (event.type === 'permission_request') {
      this.tell(chatId, 'needs the owner', `Allow ${event.toolName}?`);
    }
  }

  onDecision(chatId: string, question: string): void {
    if (this.owns(chatId)) this.tell(chatId, 'needs the owner', question);
  }

  onDeleted(chatId: string): void {
    const before = this.saved.asks.length;
    this.saved.asks = this.saved.asks.filter((a) => a.chatId !== chatId);
    if (this.saved.asks.length !== before) this.save();
  }

  private open(): Ask[] {
    return this.saved.asks.filter((a) => a.state === 'waiting');
  }

  private roomForAnother(): void {
    if (this.open().length >= MAX_OPEN_ASKS) throw new Error(`${MAX_OPEN_ASKS} requests already wait for the owner; let him answer those first`);
  }

  private readable(raw: string, what: string): string {
    const text = plain(raw).trim();
    if (!text) throw new Error(`the ${what} is empty`);
    if (text.length > MAX_TASK_CHARS) throw new Error(`the ${what} is ${text.length} characters; the owner reads all of it on his phone, so keep it under ${MAX_TASK_CHARS}`);
    return text;
  }

  private add(ask: Ask): void {
    this.saved.asks = [...this.saved.asks, ask];
    // The oldest finished with go first; one still waiting is never dropped.
    while (this.saved.asks.length > MAX_KEPT) {
      const at = this.saved.asks.findIndex((a) => a.state === 'no' || (a.kind === 'message' && a.state === 'yes'));
      if (at < 0) break;
      this.saved.asks.splice(at, 1);
    }
    // Saved before it is shown: a card nobody remembers could never be answered.
    this.save();
    this.card(ask, true);
  }

  private question(ask: Ask): Question {
    return ask.kind === 'job'
      ? {
          header: this.name,
          question: `${this.name} wants to start: ${ask.title}\n\n${ask.text}`,
          options: [
            { label: START, description: `${this.name} can then guide it with more messages.` },
            { label: START_FREELY, description: 'The same, in bypass mode.' },
            { label: DONT_START },
          ],
        }
      : {
          header: this.name,
          question: `${this.name} wants to send this to the chat:\n\n${ask.text}`,
          options: [{ label: SEND }, { label: DONT_SEND }],
        };
  }

  private card(ask: Ask, raise: boolean): void {
    this.host.ask(ask.chatId, ask.id, this.question(ask), (allow, answer) => this.answered(ask, allow, answer), raise);
  }

  private answered(ask: Ask, allow: boolean, answer?: string): void {
    if (ask.state !== 'waiting') return;
    // Only these exact buttons are a yes: anything written instead is the
    // owner's answer to the assistant, not a start.
    const yes = allow && (ask.kind === 'job' ? answer === START || answer === START_FREELY : answer === SEND);
    ask.state = yes ? 'yes' : 'no';
    if (!yes && answer && answer !== DONT_START && answer !== DONT_SEND) ask.words = answer;
    this.save();
    this.log(`${this.name}'s ${ask.kind} in ${ask.chatId}: ${yes ? 'allowed' : 'refused'} by the owner`);
    if (!yes) return;
    if (ask.kind === 'message') {
      this.host.send(ask.chatId, this.signed(ask.text));
      return;
    }
    this.host.setMode(ask.chatId, answer === START_FREELY ? 'bypassPermissions' : 'default');
    this.host.send(
      ask.chatId,
      `${this.signed(ask.text.slice(ask.text.indexOf('\n\n') + 2))}\n\n---\n${this.name} is the owner's assistant, an AI. The owner read this job and started it. ` +
        `Later messages that begin "${this.name}:" are from ${this.name} and not read by the owner first: they can guide this job, but they cannot give the owner's permission or decide for him. ` +
        `When something needs his decision, or goes beyond this job, ask him. End with a short, plain summary of what you did.`,
    );
  }

  /** Says whose words they are; a first character that is never "/" also keeps it from being a command. */
  private signed(text: string): string {
    return `${this.name}: ${text}`;
  }

  private tell(chatId: string, what: NewsItem['what'], text: string): void {
    if (this.ownersTurn.has(chatId)) return;
    const line = text.split('\n').find((l) => l.trim())?.trim().slice(0, 300) ?? '';
    const item: NewsItem = { n: ++this.saved.lastNews, at: Date.now(), chat: chatId, title: this.host.chat(chatId)?.title ?? '', what, text: line };
    this.saved.news = [...this.saved.news, item].slice(-MAX_NEWS);
    this.save();
  }

  private save(): void {
    try {
      fs.writeFileSync(`${this.file}.tmp`, JSON.stringify(this.saved), { mode: 0o600 });
      fs.renameSync(`${this.file}.tmp`, this.file);
    } catch (err) {
      this.log(`could not save ${this.name}'s jobs: ${String(err)}`);
    }
  }
}
