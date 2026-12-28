import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { registryPath } from './paths.js';

export interface SessionMeta {
  id: string;
  title: string;
  cwd: string;
  /** Claude Agent SDK session id, once known — used to resume after a daemon restart. */
  sdkSessionId?: string;
  /**
   * A fork not yet started: its sdkSessionId is still the original's, and the
   * first query resumes that with forkSession, so Claude branches the
   * conversation into a new id and the original is left as it was.
   */
  forkPending?: boolean;
  /** Super bypass: permissions the chat still asks for are allowed by the server (see setAutoApprove). */
  autoApprove?: boolean;
  permissionMode?: 'default' | 'acceptEdits' | 'bypassPermissions' | 'plan';
  /**
   * The account this chat runs on, as a config dir (null: the default
   * ~/.claude). Absent: whichever account is the default for new chats.
   */
  account?: string | null;
  model?: string;
  effort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max';
  /** What runs its turns; absent means 'claude'. */
  engine?: 'claude' | 'gemini' | 'codex';
  /** Antigravity's own session id for this chat, once known: resumed with session/load. */
  geminiSessionId?: string;
  /**
   * A fork not yet started on Gemini: geminiSessionId is still the original's,
   * and the first Gemini turn branches it with session/fork (or, where agy
   * cannot, starts afresh told the chat so far) so the original is untouched.
   */
  geminiForkPending?: boolean;
  /**
   * The Gemini account this chat runs on, as a config dir (null: the default
   * ~/.gemini). Absent: whichever Gemini account is the default for new chats.
   */
  geminiAccount?: string | null;
  /**
   * The Codex account this chat runs on, as a CODEX_HOME (null: the default
   * ~/.codex). Absent: whichever Codex account is the default for new chats.
   */
  codexAccount?: string | null;
  /** The Gemini model chosen for this chat; absent is Antigravity's default. */
  geminiModel?: string;
  /** The Gemini thinking level chosen for this chat; absent is the model's default. */
  geminiEffort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max';
  /** Codex's own thread id for this chat, once known: resumed with thread/resume. */
  codexThreadId?: string;
  /**
   * A fork not yet started on Codex: codexThreadId is still the original's,
   * and the first Codex turn branches it with thread/fork (or, where Codex
   * cannot, starts afresh told the chat so far) so the original is untouched.
   */
  codexForkPending?: boolean;
  /** The Codex model chosen for this chat; absent is Codex's default. */
  codexModel?: string;
  /** The Codex reasoning effort chosen for this chat; absent is the model's default. */
  codexEffort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max';
  /**
   * The seq of the first event each engine has not seen. When a chat moves,
   * the engine taking over is told what happened from here on.
   */
  engineSeen?: { claude?: number; gemini?: number; codex?: number };
  createdAt: number;
  lastActivityAt: number;
  /**
   * Images this conversation has sent, counted rather than derived: the event
   * log is rotated and the tail is capped, so it cannot be recounted later.
   */
  imageCount?: number;
  /**
   * Completed turns, so the namer knows how far the work has moved since it
   * last looked. Counted rather than derived from the event log because the
   * log holds tool calls and deltas too, and "twenty turns" is the unit a
   * person would use.
   */
  turns?: number;
  /**
   * When the title was last generated.
   *
   * Time rather than a turn count: a turn is anything from a one-word answer to
   * an hour of work, so counting them measures nothing anyone can feel.
   */
  titledAt?: number;
  /**
   * You named this one. Nothing generated ever replaces it -- a tab you
   * deliberately called something is a decision, not a placeholder.
   */
  titleSetByUser?: boolean;
  /**
   * The model the SDK last said this session was running.
   *
   * Observed, not chosen -- `model` above is the preference. They disagree when
   * no preference is stored: a resumed conversation then continues on the model
   * its transcript recorded rather than the account default. Refreshed at every launch,
   * so a value left over from a previous daemon is corrected as soon as the
   * session starts rather than believed.
   */
  activeModel?: string;
  /**
   * The event `/clear` or `/new` arrived at, if one ever did.
   *
   * Naming reads from here rather than from the top of the log. What came
   * before belongs to a conversation Claude itself can no longer see, and it is
   * the loudest thing in the transcript -- name from it and a cleared tab keeps
   * describing the work you just finished.
   */
  clearedAt?: number;
  /**
   * Names this conversation has worn, oldest first. A proposal matching one of
   * them is the other half of a subject the tab already covers, not a new one.
   */
  pastTitles?: string[];
  /** A different name proposed by the last look and held for the next to confirm. */
  pendingTitle?: string;
}

export class Registry {
  private sessions = new Map<string, SessionMeta>();
  private readonly filePath: string;
  /** Set once the file belongs to a newer daemon: what changes here is told to it, not written. */
  handedOver: (() => void) | null = null;

  constructor(filePath: string = registryPath) {
    this.filePath = filePath;
  }

  /**
   * Returns the path the previous registry was quarantined to if it was
   * unreadable, else null. A missing file is not a failure (first run).
   *
   * Starting empty on a parse error is not survivable on its own: the very next
   * save() — touch() runs on every message — would overwrite the only copy of
   * every session's title, cwd and sdkSessionId. Moving the bad file aside
   * keeps it recoverable and makes the loss visible in the log instead of
   * looking like the sidebar spontaneously forgot everything.
   */
  load(): string | null {
    let raw: string;
    try {
      raw = fs.readFileSync(this.filePath, 'utf8');
    } catch {
      return null; // first run
    }
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (!Array.isArray(parsed)) throw new Error('registry is not an array');
      for (const meta of parsed as SessionMeta[]) {
        // Skip junk entries rather than letting one bad record poison the load.
        if (meta && typeof meta.id === 'string') this.sessions.set(meta.id, meta);
      }
      return null;
    } catch {
      this.sessions.clear();
      const quarantine = `${this.filePath}.corrupt-${Date.now()}`;
      try {
        fs.renameSync(this.filePath, quarantine);
      } catch {
        return this.filePath; // couldn't even move it; at least name it
      }
      return quarantine;
    }
  }

  /**
   * Atomic replace. save() runs on every sent message, so a plain
   * writeFileSync interrupted by the SIGTERM of an extension upgrade — exactly
   * when it is most likely to be interrupted — left a truncated JSON file,
   * which load() then treated as "start empty".
   */
  save(): void {
    if (this.handedOver) return this.handedOver();
    const payload = JSON.stringify([...this.sessions.values()], null, 2);
    const tmp = `${this.filePath}.tmp-${process.pid}`;
    const fd = fs.openSync(tmp, 'w');
    try {
      fs.writeFileSync(fd, payload);
      try {
        fs.fsyncSync(fd);
      } catch {
        // some filesystems (and some container overlays) don't support fsync
      }
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, this.filePath);
  }

  /** A chat as another version of the daemon has it. The object stays the same: a session keeps hold of it. */
  adopt(meta: SessionMeta): void {
    const own = this.sessions.get(meta.id);
    if (!own) {
      this.sessions.set(meta.id, meta);
      return;
    }
    for (const key of Object.keys(own)) if (!(key in meta)) delete (own as unknown as Record<string, unknown>)[key];
    Object.assign(own, meta);
  }

  list(): SessionMeta[] {
    return [...this.sessions.values()].sort((a, b) => b.lastActivityAt - a.lastActivityAt);
  }

  get(id: string): SessionMeta | undefined {
    return this.sessions.get(id);
  }

  create(cwd: string, title?: string): SessionMeta {
    const now = Date.now();
    const meta: SessionMeta = {
      id: randomUUID(),
      title: title ?? `Session ${this.sessions.size + 1}`,
      cwd,
      createdAt: now,
      lastActivityAt: now,
    };
    this.sessions.set(meta.id, meta);
    this.save();
    return meta;
  }

  /**
   * A new chat that carries on from [sourceId]'s conversation: same folder,
   * engine, model, effort and permissions, its history copied by [copyLog] so
   * the fork opens showing what came before. Each engine branches its own
   * conversation on the fork's first message there (forkPending,
   * geminiForkPending, codexForkPending).
   */
  fork(sourceId: string, copyLog: (fromId: string, toId: string) => void): SessionMeta {
    const source = this.sessions.get(sourceId);
    if (!source) throw new Error(`unknown session ${sourceId}`);
    if (!source.sdkSessionId && !source.geminiSessionId && !source.codexThreadId) throw new Error('This chat has no conversation to fork yet');
    const meta = this.create(source.cwd, `${source.title} (fork)`);
    if (source.sdkSessionId) {
      meta.sdkSessionId = source.sdkSessionId;
      meta.forkPending = true;
    }
    if (source.geminiSessionId) {
      meta.geminiSessionId = source.geminiSessionId;
      meta.geminiForkPending = true;
    }
    if (source.codexThreadId) {
      meta.codexThreadId = source.codexThreadId;
      meta.codexForkPending = true;
    }
    // Named for what it is; the auto-titler must not rename it to its parent's name.
    meta.titleSetByUser = true;
    if (source.model) meta.model = source.model;
    if (source.effort) meta.effort = source.effort;
    if (source.permissionMode) meta.permissionMode = source.permissionMode;
    if (source.engine) meta.engine = source.engine;
    if (source.geminiModel) meta.geminiModel = source.geminiModel;
    if (source.geminiEffort) meta.geminiEffort = source.geminiEffort;
    // agy keeps its conversations per account: the fork branches it where it lives.
    if (source.geminiAccount !== undefined) meta.geminiAccount = source.geminiAccount;
    if (source.codexModel) meta.codexModel = source.codexModel;
    if (source.codexEffort) meta.codexEffort = source.codexEffort;
    // Codex keeps its threads per CODEX_HOME: the fork branches it where it lives.
    if (source.codexAccount !== undefined) meta.codexAccount = source.codexAccount;
    // The log is copied as is, so its positions mean the same in the fork.
    if (source.engineSeen) meta.engineSeen = { ...source.engineSeen };
    if (source.clearedAt !== undefined) meta.clearedAt = source.clearedAt;
    copyLog(source.id, meta.id);
    this.save();
    return meta;
  }

  rename(id: string, title: string, opts: { byUser?: boolean } = {}): void {
    const meta = this.sessions.get(id);
    if (meta) {
      meta.title = title;
      if (opts.byUser) meta.titleSetByUser = true;
      this.save();
    }
  }

  touch(id: string): void {
    const meta = this.sessions.get(id);
    if (meta) {
      meta.lastActivityAt = Date.now();
      this.save();
    }
  }

  delete(id: string): void {
    this.sessions.delete(id);
    this.save();
  }
}
