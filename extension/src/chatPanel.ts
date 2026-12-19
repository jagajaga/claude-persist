import * as vscode from 'vscode';
import {
  formatAccountUsage,
  formatCodexAccountUsage,
  formatCodexLimitCompact,
  formatGeminiAccountUsage,
  formatGeminiQuotaCompact,
  isCodexLimitExhausted,
  isGeminiQuotaExhausted,
} from './rateLimits';
import { resourceRootPaths } from './resourceRoots';
import { DownloadServer } from './downloadServer';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type {
  AccountInfo,
  Attachment,
  CodexAccountInfo,
  CodexLimit,
  Engine,
  EngineModel,
  GeminiAccountInfo,
  ModelDescriptor,
  PersistedEvent,
  SessionInfo,
} from '@claude-persist/shared';
import type { DaemonClient } from './daemonClient';
import { mergeExtraModels } from './models';
import { chipLabel, findGitDir, registeredWorktrees, workPlaces } from './gitBranch';
import { dirsInUseBySession } from './activeDirs';

export const VIEW_TYPE = 'claudePersist.chat';

const IMAGE_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
};
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const IMAGE_MIMES = new Set(Object.values(IMAGE_TYPES));
const uploadsDir = path.join(os.homedir(), '.claude-persist', 'uploads');

/** Extensions we will render a preview for. */
const PREVIEWABLE = /\.(png|jpe?g|gif|webp|bmp|svg|avif|mp4|webm|mov|m4v)$/i;
/**
 * Files worth handing to the browser rather than opening in an editor.
 *
 * An allowlist rather than "any path": filenames appear in prose constantly,
 * and turning every one into a download control would be noise. These are the
 * things a turn *produces* for you to take away -- archives, documents, dumps
 * -- none of which an editor can show you anyway.
 */
const DOWNLOADABLE =
  /\.(zip|tar|tgz|gz|bz2|xz|7z|rar|pdf|csv|tsv|xlsx|docx|pptx|odt|ods|log|patch|diff|sqlite|db)$/i;

/** Of those, the ones that need a player rather than an <img>. */
export const PLAYABLE = /\.(mp4|webm|mov|m4v)$/i;
/** Absolute POSIX-ish paths inside chat text, e.g. /home/me/shot.png */
const PATH_IN_TEXT = /(?:^|[\s"'`(\[<])(\/[^\s"'`)\]>:]+\.[A-Za-z0-9]+)/g;
/** Don't inline a huge file as a preview. */
const MAX_PREVIEW_BYTES = 12 * 1024 * 1024;

/** An https URL to something previewable, as it appears in prose. */
const URL_IN_TEXT = /https:\/\/[^\s<>"')\]]+/g;

/**
 * Everything previewable mentioned anywhere in a payload: absolute paths, and
 * https URLs.
 *
 * Covers attachment refs and things that merely appear in message text or a
 * tool result, because "here's the screenshot at /tmp/x.png" should preview --
 * and so should the rendered clip an agent just uploaded, which is where the
 * output of this kind of work actually lives. Local temp files are usually
 * deleted by the time anyone looks; the URL is the copy that survives.
 */
/**
 * Absolute paths to downloadable files mentioned anywhere in a payload.
 *
 * Separate from collectImagePaths because the two answer different questions: a
 * preview needs a URL the webview can render, a download needs only the fact
 * that the file is there, since the URL is minted per tap and expires.
 */
function collectDownloadPaths(value: unknown, into = new Set<string>()): Set<string> {
  if (typeof value === 'string') {
    if (path.isAbsolute(value) && DOWNLOADABLE.test(value)) into.add(value);
    for (const m of value.matchAll(PATH_IN_TEXT)) {
      if (DOWNLOADABLE.test(m[1])) into.add(m[1]);
    }
    return into;
  }
  if (Array.isArray(value)) {
    for (const v of value) collectDownloadPaths(v, into);
    return into;
  }
  if (value && typeof value === 'object') {
    for (const v of Object.values(value)) collectDownloadPaths(v, into);
  }
  return into;
}

function collectImagePaths(value: unknown, into = new Set<string>()): Set<string> {
  if (typeof value === 'string') {
    if (path.isAbsolute(value) && PREVIEWABLE.test(value)) into.add(value);
    for (const m of value.matchAll(PATH_IN_TEXT)) {
      if (PREVIEWABLE.test(m[1])) into.add(m[1]);
    }
    for (const m of value.matchAll(URL_IN_TEXT)) {
      if (PREVIEWABLE.test(m[0])) into.add(m[0]);
    }
    return into;
  }
  if (Array.isArray(value)) {
    for (const v of value) collectImagePaths(v, into);
    return into;
  }
  if (value && typeof value === 'object') {
    for (const v of Object.values(value)) collectImagePaths(v, into);
  }
  return into;
}
/** Matches the daemon's default; "Load earlier" multiplies it. */
const REPLAY_LIMIT = 400;

/**
 * Where the webview may load images from. Images referenced in a chat live
 * wherever the user put them, so this spans the workspace, home, temp and our
 * own uploads — but not all of `/`, which would let any rendered path be read.
 */
function resourceRoots(): vscode.Uri[] {
  const folders = (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath);
  return resourceRootPaths(uploadsDir, folders).map((p) => vscode.Uri.file(p));
}

/** Whether the panel should flag a broken connection at all. */
function connectionIndicatorEnabled(): boolean {
  return vscode.workspace
    .getConfiguration('claudePersist')
    .get<boolean>('connectionIndicator', true);
}

/** Persist an upload beside the session; returns null if it can't be written. */
function saveUpload(sessionId: string, name: string, bytes: Buffer): string | null {
  try {
    const dir = path.join(uploadsDir, sessionId);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${Date.now()}-${name.replace(/[/\\]/g, '_')}`);
    fs.writeFileSync(file, bytes);
    return file;
  } catch {
    return null; // preview is a nicety; never fail the send over it
  }
}

interface PanelEntry {
  panel: vscode.WebviewPanel;
  sessionId: string;
  lastSeq: number;
  ready: boolean;
  queue: unknown[];
  cwd?: string;
  /** Watches this session's own .git/HEAD so the branch chip tracks its cwd. */
  branchWatcher?: fs.FSWatcher;
  /** Last value pushed to the webview, so repeated fs events post once. */
  branchKey?: string;
  /**
   * Worktrees seen in use since this turn began. An agent between two commands
   * has no process in its worktree for that instant; without this the list
   * would blink entries in and out while it works.
   */
  worktreesThisTurn: Set<string>;
  /** Watches the worktree registry, so held worktrees update live. */
  registryWatcher?: fs.FSWatcher;
  /** How many events this panel asks for; grows when the user loads earlier. */
  replayLimit: number;
  baseTitle: string;
  pendingAttachments: Attachment[];
  /** In-flight chunked uploads from the browser, keyed by uploadId. */
  uploads: Map<string, { name: string; mediaType: string; total: number; chunks: string[] }>;
}

/**
 * One webview panel (a native editor tab) per session. Panels are disposable:
 * on window reload the serializer re-creates them and we re-attach to the
 * daemon with the last seen seq, replaying whatever happened while detached.
 */
export class ChatPanelManager {
  private panels = new Map<string, PanelEntry>();

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly client: () => DaemonClient | null,
    /** Connects (or reconnects) to the daemon; used when client() is null. */
    private readonly ensure?: () => Promise<DaemonClient>,
    /** Called whenever the user is looking at a session's chat tab. */
    private readonly onViewed?: (sessionId: string) => void,
  ) {}

  /** Current client, or connect on demand — never silently null for actions. */
  private async requireClient(): Promise<DaemonClient | null> {
    const existing = this.client();
    if (existing?.connected) return existing;
    if (!this.ensure) return null;
    try {
      return await this.ensure();
    } catch {
      return null;
    }
  }

  /** How many subagents this session has working; drives the composer chip. */
  handleAgents(sessionId: string, agents: Array<{ id: string; description: string }>): void {
    const entry = this.panels.get(sessionId);
    if (!entry) return;
    this.post(entry, { type: 'agents', agents });
  }

  handleEvent(sessionId: string, event: PersistedEvent): void {
    const entry = this.panels.get(sessionId);
    if (!entry) return;
    entry.lastSeq = Math.max(entry.lastSeq, event.seq + 1);
    // Reflect the working state in the editor tab title, so it's visible
    // even when the tab is not focused.
    if (event.event.type === 'status') {
      // A finished turn releases its worktrees: keeping them would turn the
      // list into everywhere this chat has ever worked.
      if (event.event.status !== 'running') {
        entry.worktreesThisTurn.clear();
        entry.branchKey = undefined;
        this.updateBranch(entry);
      }
      entry.panel.title =
        (event.event.status === 'running' ? '⧗ ' : '') + entry.baseTitle;
      if (entry.panel.visible) this.onViewed?.(sessionId);
    }
    this.post(entry, { type: 'event', event });
  }

  handleDelta(sessionId: string, text: string): void {
    const entry = this.panels.get(sessionId);
    if (entry) this.post(entry, { type: 'delta', text });
  }

  handleThinkingDelta(sessionId: string, text: string): void {
    const entry = this.panels.get(sessionId);
    if (entry) this.post(entry, { type: 'thinkingDelta', text });
  }

  handleModels(models: ModelDescriptor[]): void {
    this.lastModels = models;
    const merged = this.mergedModels();
    for (const entry of this.panels.values()) {
      this.post(entry, { type: 'models', models: merged });
    }
  }

  /** Last SDK-probed model list, before extraModels merging. */
  private lastModels: ModelDescriptor[] = [];
  /** Last known Gemini models, installed flag, and accounts. */
  private lastGeminiModels: EngineModel[] = [];
  private lastGeminiInstalled = false;
  private lastGeminiAccounts: GeminiAccountInfo[] = [];
  /** The same for Codex. */
  private lastCodexModels: EngineModel[] = [];
  private lastCodexInstalled = false;
  private lastCodexAccounts: CodexAccountInfo[] = [];
  /** Serves a granted file to the browser; binds a port only once one is asked for. */
  private readonly downloads = new DownloadServer(() => resourceRootPaths(uploadsDir, (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath)));

  /** Broadcast from the daemon whenever the active/known accounts change. */
  handleAccounts(accounts: AccountInfo[]): void {
    this.lastAccounts = accounts;
    // Formatted here rather than in the webview so the picker and the status
    // bar cannot disagree about which window is closest or how it reads.
    const now = Date.now();
    const withUsage = accounts.map((account) => ({
      ...account,
      usageLabel: formatAccountUsage(account.lastUsage ?? null, now, account.active),
    }));
    for (const entry of this.panels.values()) {
      this.post(entry, { type: 'accounts', accounts: withUsage });
    }
  }

  /** Broadcast from the daemon whenever the active/known Gemini accounts change. */
  handleGeminiAccounts(accounts: GeminiAccountInfo[]): void {
    this.lastGeminiAccounts = accounts;
    const now = Date.now();
    const withUsage = accounts.map((account) => ({
      ...account,
      usageLabel: formatGeminiAccountUsage(account.lastUsage ?? null, now, account.active),
      exhausted: isGeminiQuotaExhausted(account.lastUsage?.quotas),
    }));
    const ready = accounts.some((a) => a.signedIn);
    const activeAcc = accounts.find((a) => a.active && a.signedIn) ?? accounts.find((a) => a.signedIn);
    const quotaLabel = formatGeminiQuotaCompact(activeAcc?.lastUsage?.quotas);
    const exhausted = isGeminiQuotaExhausted(activeAcc?.lastUsage?.quotas);
    const installed = this.lastGeminiInstalled || ready;
    for (const entry of this.panels.values()) {
      this.post(entry, { type: 'geminiAccounts', accounts: withUsage });
      this.post(entry, {
        type: 'gemini',
        ready,
        installed,
        models: this.lastGeminiModels,
        ...(quotaLabel ? { quotaLabel } : {}),
        exhausted,
      });
    }
    if (ready && this.lastGeminiModels.length === 0) {
      const client = this.client();
      if (client?.connected) {
        void client
          .listGeminiModels()
          .then((models) => {
            if (!models.length) return;
            this.lastGeminiModels = models;
            for (const entry of this.panels.values()) {
              this.post(entry, {
                type: 'gemini',
                ready: true,
                installed,
                models,
                ...(quotaLabel ? { quotaLabel } : {}),
                exhausted,
              });
            }
          })
          .catch(() => undefined);
      }
    }
  }

  /**
   * Broadcast from the daemon whenever the active/known Codex accounts change.
   * Also how a Codex sign-in finishes: the device-code login has no code to
   * hand back, so the panel learns it worked from this push.
   */
  handleCodexAccounts(accounts: CodexAccountInfo[]): void {
    this.lastCodexAccounts = accounts;
    const summary = codexSummary(accounts, null, this.lastCodexInstalled);
    for (const entry of this.panels.values()) {
      this.post(entry, { type: 'codexAccounts', accounts: codexAccountsForPanel(accounts) });
      this.post(entry, { type: 'codex', ...summary, models: this.lastCodexModels });
    }
    if (summary.ready && this.lastCodexModels.length === 0) {
      const client = this.client();
      if (client?.connected) {
        void client
          .listCodexModels()
          .then((models) => {
            if (!models.length) return;
            this.lastCodexModels = models;
            for (const entry of this.panels.values()) {
              this.post(entry, { type: 'codex', ...summary, models });
            }
          })
          .catch(() => undefined);
      }
    }
  }

  /** Last known account list, account-wide like the model list. */
  private lastAccounts: AccountInfo[] = [];

  private mergedModels(): ModelDescriptor[] {
    const extras = vscode.workspace
      .getConfiguration('claudePersist')
      .get<string[]>('extraModels', []);
    return mergeExtraModels(this.lastModels, extras);
  }

  /** Tell every panel whether to flag a broken connection. */
  refreshConnectionIndicator(): void {
    const enabled = connectionIndicatorEnabled();
    for (const entry of this.panels.values()) {
      this.post(entry, { type: 'connectionIndicator', enabled });
    }
  }

  /** Re-push the model list to open panels (after extraModels changes). */
  refreshModels(): void {
    if (this.lastModels.length === 0) return;
    const models = this.mergedModels();
    for (const entry of this.panels.values()) {
      this.post(entry, { type: 'models', models });
    }
  }

  /**
   * Sign in, from the Command Palette.
   *
   * The login card has to live inside a webview — see addAccountInteractively
   * for why the code box cannot be a QuickInput — so this needs a panel. A user
   * who has never used this extension has none, and telling them "open a chat
   * first, then find the model pill" is exactly the dead end this command
   * exists to remove. So: use an open panel if there is one, otherwise open the
   * most recent session, and only ask them to create one if there are none.
   */
  async addAccountFromCommand(sessions: SessionInfo[]): Promise<void> {
    const open = [...this.panels.values()].find((entry) => entry.panel.visible)
      ?? [...this.panels.values()][0];
    if (open) {
      open.panel.reveal();
      await this.addAccountInteractively(open);
      return;
    }
    const newest = [...sessions].sort((a, b) => b.lastActivityAt - a.lastActivityAt)[0];
    if (!newest) {
      void vscode.window.showInformationMessage(
        'Claude Persist: create a session first — sign-in happens inside a chat panel.',
      );
      return;
    }
    await this.openSession(newest);
    const entry = this.panels.get(newest.id);
    if (entry) await this.addAccountInteractively(entry);
  }

  async openSession(info: SessionInfo): Promise<void> {
    const existing = this.panels.get(info.id);
    if (existing) {
      existing.panel.reveal();
      return;
    }
    const panel = vscode.window.createWebviewPanel(
      VIEW_TYPE,
      info.title,
      vscode.ViewColumn.Active,
      { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: resourceRoots() },
    );
    this.bindPanel(panel, info.id, info.title);
  }

  /** Called both for fresh panels and for panels restored by the serializer. */
  bindPanel(panel: vscode.WebviewPanel, sessionId: string, title?: string): void {
    if (title) panel.title = title;
    // Set here, not only at creation: this method also runs for panels restored
    // by the serializer, which keep whatever options they were serialized with.
    // Since surviving a reload is this extension's whole point, nearly every
    // panel is a restored one — so setting localResourceRoots only in
    // createWebviewPanel left image previews blocked for essentially everyone.
    panel.webview.options = {
      enableScripts: true,
      localResourceRoots: resourceRoots(),
    };
    const entry: PanelEntry = {
      panel,
      sessionId,
      lastSeq: 0,
      ready: false,
      queue: [],
      baseTitle: title ?? panel.title,
      worktreesThisTurn: new Set<string>(),
      pendingAttachments: [],
      uploads: new Map(),
      replayLimit: REPLAY_LIMIT,
    };
    this.panels.set(sessionId, entry);
    panel.onDidChangeViewState((e) => {
      if (e.webviewPanel.visible) this.onViewed?.(sessionId);
    });
    if (panel.visible) this.onViewed?.(sessionId);
    panel.webview.html = this.html(panel.webview, sessionId);

    panel.webview.onDidReceiveMessage(async (msg: Record<string, unknown>) => {
      if (msg.type === 'clientError') {
        void vscode.window.showErrorMessage(`Claude Persist webview error: ${String(msg.message)}`);
        return;
      }
      if (msg.type === 'notify') {
        void vscode.window.showWarningMessage(`Claude Persist: ${String(msg.message)}`);
        return;
      }
      // Chunked upload from the user's device (browser). Chunks are acked
      // individually so the webview can show real delivery progress on slow
      // connections. Images become vision blocks, anything else is written
      // server-side and attached as a path.
      if (msg.type === 'uploadBegin') {
        entry.uploads.set(String(msg.uploadId), {
          name: String(msg.name || 'file').replace(/[^\w.\-]+/g, '_').slice(-80) || 'file',
          mediaType: String(msg.mediaType || 'application/octet-stream'),
          total: Math.max(1, Number(msg.chunks) || 1),
          chunks: [],
        });
        return;
      }
      if (msg.type === 'uploadChunk') {
        const uploadId = String(msg.uploadId);
        const up = entry.uploads.get(uploadId);
        if (!up) return;
        const index = Number(msg.index);
        up.chunks[index] = String(msg.data || '');
        const received = up.chunks.filter((c) => c !== undefined).length;
        this.post(entry, { type: 'uploadAck', uploadId, received, total: up.total });
        if (received < up.total) return;
        entry.uploads.delete(uploadId);
        const data = up.chunks.join('');
        const bytes = Buffer.from(data, 'base64');
        if (IMAGE_MIMES.has(up.mediaType) && bytes.byteLength <= MAX_IMAGE_BYTES) {
          // Save a copy too: the base64 goes to the model but is never
          // persisted, so without a file on disk the thumbnail would vanish on
          // the next reload.
          const savedPath = saveUpload(sessionId, up.name, bytes);
          entry.pendingAttachments.push({
            kind: 'image',
            name: up.name,
            mediaType: up.mediaType,
            data,
            ...(savedPath ? { path: savedPath } : {}),
          });
        } else {
          const dir = path.join(uploadsDir, sessionId);
          fs.mkdirSync(dir, { recursive: true });
          const filePath = path.join(dir, `${Date.now()}-${up.name}`);
          fs.writeFileSync(filePath, bytes);
          entry.pendingAttachments.push({ kind: 'file', path: filePath });
        }
        this.postChips(entry);
        return;
      }
      // 'ready' must never be dropped: mark the panel ready even with no
      // daemon connection yet, so reattachAll() finds it after connect.
      if (msg.type === 'ping') {
        // Answer immediately, before any daemon work: the round trip is what
        // proves the browser <-> code-server hop is alive, and the payload
        // carries the second hop's state so one probe covers both.
        this.post(entry, {
          type: 'pong',
          daemon: this.client()?.connected === true,
          indicator: connectionIndicatorEnabled(),
        });
        return;
      }
      if (msg.type === 'addAccount') {
        // A name means "this account's login has lapsed, renew it": there is
        // nothing to choose and nothing to name, so skip straight to the code.
        await this.addAccountInteractively(entry, typeof msg.account === 'string' ? msg.account : undefined, 'claude');
        return;
      }
      if (msg.type === 'addGeminiAccount') {
        await this.addAccountInteractively(entry, typeof msg.account === 'string' ? msg.account : undefined, 'gemini');
        return;
      }
      if (msg.type === 'addCodexAccount') {
        await this.addAccountInteractively(entry, typeof msg.account === 'string' ? msg.account : undefined, 'codex');
        return;
      }
      if (msg.type === 'copyText') {
        // Through the host: a webview's navigator.clipboard needs a permission
        // that code-server in Firefox does not grant.
        const text = String(msg.text ?? '');
        if (text) {
          await vscode.env.clipboard.writeText(text);
          void vscode.window.setStatusBarMessage(`Copied ${text}`, 3000);
        }
        return;
      }
      if (msg.type === 'loginCode') {
        const client = await this.requireClient();
        if (!client) return;
        const loginId = String(msg.loginId ?? '');
        const code = String(msg.code ?? '');
        if (msg.engine === 'gemini') {
          const result = await client
            .finishGeminiLogin(loginId, code)
            .then((status) => ({ ok: status.signedIn, ...(status.signedIn ? {} : { error: 'Sign-in did not complete.' }) }))
            .catch((err: unknown) => ({
              ok: false,
              error: err instanceof Error ? err.message : String(err),
            }));
          this.post(entry, { type: 'loginResult', engine: 'gemini', ...result });
          if (result.ok) this.sendGemini(entry, client);
          return;
        }
        const result = await client
          .submitLoginCode(loginId, code)
          .catch((err: unknown) => ({
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          }));
        this.post(entry, { type: 'loginResult', ...result });
        return;
      }
      if (msg.type === 'openExternal') {
        const url = String(msg.url ?? '');
        if (url.startsWith('https://')) await vscode.env.openExternal(vscode.Uri.parse(url));
        return;
      }
      if (msg.type === 'mcp') {
        await this.handleMcp(entry, msg);
        return;
      }
      if (msg.type === 'stopAgent') {
        const client = await this.requireClient();
        if (!client) return;
        const result = await client
          .stopAgent(entry.sessionId, String(msg.taskId ?? ''))
          .catch((err: unknown) => ({
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          }));
        if (!result.ok && result.error) {
          void vscode.window.showWarningMessage(`Could not stop that subagent: ${result.error}`);
        }
        return;
      }
      if (msg.type === 'loginCancel') {
        const client = await this.requireClient();
        const loginId = String(msg.loginId ?? '');
        if (msg.engine === 'gemini') void client?.cancelGeminiLogin(loginId).catch(() => undefined);
        else if (msg.engine === 'codex') void client?.cancelCodexLogin(loginId).catch(() => undefined);
        else void client?.cancelLogin(loginId).catch(() => undefined);
        return;
      }
      if (msg.type === 'switchTab') {
        // A webview cannot move between editor tabs itself; the host can.
        await vscode.commands.executeCommand(
          msg.direction === 'previous'
            ? 'workbench.action.previousEditor'
            : 'workbench.action.nextEditor',
        );
        return;
      }
      if (msg.type === 'loadEarlier') {
        // Each click reaches four times further back. No hard ceiling: past a
        // few clicks the user has explicitly asked for the whole transcript.
        entry.replayLimit *= 4;
        if (await this.requireClient()) {
          await this.attach(entry, { full: true }).catch(() => undefined);
        }
        return;
      }
      if (msg.type === 'ready') {
        entry.ready = true;
        for (const queued of entry.queue.splice(0)) void panel.webview.postMessage(queued);
        if (await this.requireClient()) {
          await this.attach(entry).catch(() => undefined);
        }
        return;
      }
      const client = await this.requireClient();
      if (!client) {
        void vscode.window.showWarningMessage(
          'Claude Persist: daemon not reachable yet — reconnecting in the background, try again in a moment.',
        );
        return;
      }
      try {
        switch (msg.type) {
          case 'send':
            await client.sendMessage(sessionId, String(msg.text ?? ''), entry.pendingAttachments);
            entry.pendingAttachments = [];
            this.post(entry, { type: 'attachments', items: [] });
            break;
          case 'pickAttachment': {
            const uris = await vscode.window.showOpenDialog({
              canSelectMany: true,
              openLabel: 'Attach',
              defaultUri: entry.cwd ? vscode.Uri.file(entry.cwd) : undefined,
            });
            for (const uri of uris ?? []) {
              const ext = path.extname(uri.fsPath).toLowerCase();
              const mediaType = IMAGE_TYPES[ext];
              if (mediaType) {
                const bytes = fs.readFileSync(uri.fsPath);
                if (bytes.byteLength > MAX_IMAGE_BYTES) {
                  void vscode.window.showWarningMessage(
                    `${path.basename(uri.fsPath)} is over 5 MB — attached as a path instead.`,
                  );
                  entry.pendingAttachments.push({ kind: 'file', path: uri.fsPath });
                } else {
                  entry.pendingAttachments.push({
                    kind: 'image',
                    name: path.basename(uri.fsPath),
                    mediaType,
                    data: bytes.toString('base64'),
                  });
                }
              } else {
                entry.pendingAttachments.push({ kind: 'file', path: uri.fsPath });
              }
            }
            this.postChips(entry);
            break;
          }
          case 'removeAttachment': {
            const index = Number(msg.index);
            if (Number.isInteger(index)) entry.pendingAttachments.splice(index, 1);
            this.postChips(entry);
            break;
          }
          case 'openFile': {
            const raw = String(msg.path ?? '');
            if (!raw) break;
            const abs = path.isAbsolute(raw)
              ? raw
              : path.join(entry.cwd ?? vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? '', raw);
            try {
              // vscode.open picks the right editor for the file type; images and
              // other binaries are not text documents and showTextDocument
              // rejects them outright ("cannot open /tmp/shot.png").
              await vscode.commands.executeCommand('vscode.open', vscode.Uri.file(abs), {
                preview: true,
              });
            } catch {
              try {
                await vscode.window.showTextDocument(vscode.Uri.file(abs), { preview: true });
              } catch {
                void vscode.window.showWarningMessage(`Claude Persist: cannot open ${abs}`);
              }
            }
            break;
          }
          case 'download': {
            const file = String(msg.path ?? '');
            const fail = (detail: string): void => {
              this.post(entry, { type: 'downloadResult', path: file, ok: false, detail });
            };
            if (!file) break;
            const local = await this.downloads.grant(file);
            if (!local) {
              fail('That file is gone, or sits outside the folders this panel may read.');
              break;
            }
            try {
              // The panel cannot do this itself: its iframe is sandboxed without
              // allow-downloads, so an <a download> there is silently ignored.
              // The workbench is not, and code-server proxies loopback ports
              // with Content-Disposition intact.
              const external = await vscode.env.asExternalUri(vscode.Uri.parse(local));
              if (/^(127\.0\.0\.1|localhost|\[::1\])(:|$)/.test(external.authority)) {
                // No proxy in front of us, so this address means nothing to the
                // browser. Say so rather than opening a link that cannot work.
                fail('This editor cannot forward a local port, so the file cannot be sent to your browser. Use the Explorer\u2019s Download instead.');
                break;
              }
              await vscode.env.openExternal(external);
              this.post(entry, { type: 'downloadResult', path: file, ok: true });
            } catch (err) {
              fail(err instanceof Error ? err.message : String(err));
            }
            break;
          }
          case 'interrupt':
            await client.interrupt(sessionId);
            break;
          case 'compact':
            await client.sendMessage(sessionId, '/compact');
            break;
          case 'permission':
            await client.permission(
              sessionId,
              String(msg.requestId),
              msg.allow === true,
              typeof msg.message === 'string' ? msg.message : undefined,
              msg.answers && typeof msg.answers === 'object'
                ? (msg.answers as Record<string, string>)
                : undefined,
            );
            break;
          case 'setPermissionMode':
            await client.setPermissionMode(
              sessionId,
              msg.mode as 'default' | 'bypassPermissions',
            );
            break;
          case 'setOptions':
            await client.setSessionOptions(sessionId, {
              ...(msg.model !== undefined
                ? { model: (msg.model as string) || null }
                : {}),
              ...(msg.effort !== undefined
                ? { effort: ((msg.effort as string) ||
                    null) as import('@claude-persist/shared').EffortLevel | null }
                : {}),
            });
            break;
          case 'setAccount': {
            const configDir = typeof msg.configDir === 'string' ? msg.configDir : null;
            const accounts = await client.setAccount(configDir);
            this.handleAccounts(accounts);
            break;
          }
          case 'setSessionAccount': {
            const configDir = typeof msg.configDir === 'string' ? msg.configDir : null;
            this.setChatAccount(await client.setSessionAccount(sessionId, configDir));
            break;
          }
          case 'setGeminiAccount': {
            const configDir = typeof msg.configDir === 'string' ? msg.configDir : null;
            const accounts = await client.setGeminiAccount(configDir);
            this.handleGeminiAccounts(accounts);
            break;
          }
          case 'setSessionGeminiAccount': {
            const configDir = typeof msg.configDir === 'string' ? msg.configDir : null;
            this.setChatAccount(await client.setSessionGeminiAccount(sessionId, configDir));
            break;
          }
          case 'setCodexAccount': {
            const configDir = typeof msg.configDir === 'string' ? msg.configDir : null;
            const accounts = await client.setCodexAccount(configDir);
            this.handleCodexAccounts(accounts);
            break;
          }
          case 'setSessionCodexAccount': {
            const configDir = typeof msg.configDir === 'string' ? msg.configDir : null;
            this.setChatAccount(await client.setSessionCodexAccount(sessionId, configDir));
            break;
          }
          case 'setCodexAccountReserve': {
            const configDir = typeof msg.configDir === 'string' ? msg.configDir : null;
            const percent = msg.custom === true
              ? await askReservePercent(typeof msg.name === 'string' ? msg.name : 'this account', msg.current)
              : reservePercent(msg.percent);
            if (percent === undefined) break;
            this.handleCodexAccounts(await client.setCodexAccountReserve(configDir, percent));
            break;
          }
          case 'setEngine': {
            if (!isEngine(msg.engine)) break;
            this.setChatAccount(await client.setSessionEngine(sessionId, msg.engine));
            break;
          }
        }
      } catch (err) {
        void vscode.window.showErrorMessage(
          `Claude Persist: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    });

    panel.onDidDispose(() => {
      const dying = this.panels.get(sessionId);
      dying?.branchWatcher?.close();
      dying?.registryWatcher?.close();
      this.panels.delete(sessionId);
      void this.client()?.detach(sessionId).catch(() => undefined);
    });
  }

  /**
   * The /mcp panel's requests. Every answer goes back to the webview as the
   * list (`mcpPanel`), a sign-in to finish (`mcpSignIn`), or why not (`mcpError`).
   */
  private async handleMcp(entry: PanelEntry, msg: Record<string, unknown>): Promise<void> {
    const action = String(msg.action ?? 'list');
    const server = String(msg.server ?? '');
    const client = await this.requireClient();
    if (!client) {
      this.post(entry, { type: 'mcpError', action, server, error: 'The Claude Persist daemon is not reachable yet. Try again in a moment.' });
      return;
    }
    const id = entry.sessionId;
    try {
      if (action === 'signIn') {
        const start = await client.mcpSignIn(id, server);
        this.post(entry, { type: 'mcpSignIn', ...start });
        await this.openMcpSignIn(start.authUrl, start.redirectUri);
        return;
      }
      if (action === 'open') {
        await this.openMcpSignIn(String(msg.url ?? ''), typeof msg.redirectUri === 'string' ? msg.redirectUri : undefined);
        return;
      }
      const panel =
        action === 'reconnect' ? await client.mcpReconnect(id, server)
        : action === 'enable' || action === 'disable' ? await client.mcpSetEnabled(id, server, action === 'enable')
        : action === 'callback' ? await client.mcpSignInCallback(id, server, String(msg.callbackUrl ?? ''))
        : action === 'signOut' ? await client.mcpSignOut(id, server)
        : await client.mcpServers(id);
      this.post(entry, { type: 'mcpPanel', action, server, panel });
    } catch (err) {
      const text = err instanceof Error ? err.message : String(err);
      this.post(entry, {
        type: 'mcpError',
        action,
        server,
        error: /Unknown op: mcp/.test(text)
          ? 'The Claude Persist daemon running here is too old for /mcp. Reload the window to start the new one.'
          : text,
      });
    }
  }

  /**
   * Open a sign-in page in the browser. Its redirect is a localhost port that
   * Claude Code listens on: on a remote (SSH, a container) VS Code can forward
   * that port to this machine, and when it forwards it to the same number the
   * redirect reaches Claude Code and the sign-in finishes by itself. The paste
   * box stays either way, for when it does not.
   */
  private async openMcpSignIn(authUrl: string, redirectUri?: string): Promise<void> {
    if (!/^https?:\/\//i.test(authUrl)) return;
    if (redirectUri && /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?\//i.test(redirectUri)) {
      await vscode.env.asExternalUri(vscode.Uri.parse(redirectUri)).then(undefined, () => undefined);
    }
    await vscode.env.openExternal(vscode.Uri.parse(authUrl, true));
  }

  /**
   * Tell an open panel which account its chat runs on. A chat moves without
   * this window asking (the phone, another window, a limit), so this follows
   * every sessions_changed rather than only our own switches.
   */
  setChatAccount(info: SessionInfo): void {
    const entry = this.panels.get(info.id);
    if (!entry) return;
    // The engine too: a chat moves to Gemini or Codex from the phone, or from a limit notice.
    this.post(entry, {
      type: 'chatEngine',
      engine: info.engine ?? 'claude',
      model: info.model ?? '',
      activeModel: info.activeModel ?? '',
      effort: info.effort ?? '',
    });
    if (typeof info.account === 'string') {
      this.post(entry, { type: 'chatAccount', account: info.account, accountDir: info.accountDir ?? null });
    }
    if (typeof info.geminiAccount === 'string') {
      this.post(entry, { type: 'chatGeminiAccount', account: info.geminiAccount, accountDir: info.geminiAccountDir ?? null });
    }
    if (typeof info.codexAccount === 'string') {
      this.post(entry, { type: 'chatCodexAccount', account: info.codexAccount, accountDir: info.codexAccountDir ?? null });
    }
  }

  /** Whether Codex is installed and signed in here, its limits/accounts, and its models, for the engine and model menus. */
  private sendCodex(entry: PanelEntry, client: DaemonClient): void {
    void Promise.all([
      client.codexStatus().catch(() => null),
      client.listCodexAccounts().catch(() => null),
    ]).then(async ([status, accounts]) => {
      if (!status && !accounts) return; // an older server: no Codex
      const installed = status?.installed ?? (Array.isArray(accounts) && accounts.length > 0);
      this.lastCodexInstalled = installed;
      const summary = codexSummary(accounts ?? [], status, installed);
      const models = summary.ready ? await client.listCodexModels().catch(() => []) : [];
      if (models.length) this.lastCodexModels = models;
      this.post(entry, { type: 'codex', ...summary, models });
      if (accounts) {
        this.lastCodexAccounts = accounts;
        this.post(entry, { type: 'codexAccounts', accounts: codexAccountsForPanel(accounts) });
      }
    });
  }

  /** Whether Antigravity is signed in here, its quotas/accounts, and its models, for the engine and model menus. */
  private sendGemini(entry: PanelEntry, client: DaemonClient): void {
    void Promise.all([
      client.geminiStatus().catch(() => null),
      client.listGeminiAccounts().catch(() => null),
    ]).then(async ([status, accounts]) => {
      if (!status && !accounts) return; // an older server: no Gemini
      const installed = status?.installed ?? (Array.isArray(accounts) && accounts.length > 0);
      this.lastGeminiInstalled = installed;
      const ready = Boolean((status?.installed && status?.signedIn) || accounts?.some((a) => a.signedIn));
      const models = ready ? await client.listGeminiModels().catch(() => []) : [];
      if (models.length) this.lastGeminiModels = models;
      const activeAcc = accounts?.find((a) => a.active && a.signedIn) ?? accounts?.find((a) => a.signedIn);
      const quotas = activeAcc?.lastUsage?.quotas ?? status?.quotas;
      const quotaLabel = formatGeminiQuotaCompact(quotas);
      const exhausted = isGeminiQuotaExhausted(quotas);
      this.post(entry, {
        type: 'gemini',
        ready,
        installed,
        models,
        ...(quotaLabel ? { quotaLabel } : {}),
        exhausted,
      });
      if (accounts) {
        const now = Date.now();
        this.lastGeminiAccounts = accounts;
        this.post(entry, {
          type: 'geminiAccounts',
          accounts: accounts.map((account) => ({
            ...account,
            usageLabel: formatGeminiAccountUsage(account.lastUsage ?? null, now, account.active),
            exhausted: isGeminiQuotaExhausted(account.lastUsage?.quotas),
          })),
        });
      }
    });
  }

  /** Update an open panel's tab title after a rename. */
  setTitle(sessionId: string, title: string): void {
    const entry = this.panels.get(sessionId);
    if (!entry) return;
    const running = entry.panel.title.startsWith('⧗');
    entry.baseTitle = title;
    entry.panel.title = (running ? '⧗ ' : '') + title;
  }

  /** Re-attach every open panel — used after the daemon connection is (re)established. */
  async reattachAll(): Promise<void> {
    for (const entry of this.panels.values()) {
      if (entry.ready) await this.attach(entry).catch(() => undefined);
    }
  }

  /**
   * Sign in to a new account without a terminal.
   *
   * The daemon drives the CLI with piped stdio, which is what selects the
   * hosted-callback flow: the TTY path starts a loopback callback server and
   * redirects to localhost, which is simply wrong under code-server, where the
   * browser is on the user's machine and the CLI is on the server. So the user
   * gets a link and a box to paste the code into, and never sees a shell.
   */
  /**
   * Start a sign-in for one named account and hand the code box to the panel.
   *
   * Shared by adding an account and renewing one whose login has lapsed: both
   * are the same exchange, and the second has nothing left to ask.
   */
  private async startLoginFor(
    entry: PanelEntry,
    name: string,
    engine: Engine = 'claude',
  ): Promise<void> {
    const client = await this.requireClient();
    if (!client) {
      void vscode.window.showWarningMessage('Claude Persist: daemon not reachable — try again in a moment.');
      return;
    }
    let login: { loginId: string; url: string; userCode?: string };
    try {
      login = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: `Preparing sign-in for "${name}"…` },
        () =>
          engine === 'gemini'
            ? client.startGeminiLogin(name)
            : engine === 'codex'
              ? client.startCodexLogin(name)
              : client.startLogin(name),
      );
    } catch (err) {
      void vscode.window.showErrorMessage(
        `Could not start sign-in: ${err instanceof Error ? err.message : String(err)}`,
      );
      return;
    }
    if (engine === 'codex') {
      // A device code: the page asks for the code, so the panel shows it (with
      // copy and open buttons) before any browser tab covers it up.
      this.post(entry, {
        type: 'loginPrompt',
        engine,
        loginId: login.loginId,
        name,
        url: login.url,
        userCode: login.userCode ?? '',
      });
      return;
    }
    // openExternal goes through the remote's port/URI forwarding, so it opens on
    // the machine the user is actually sitting at.
    await vscode.env.openExternal(vscode.Uri.parse(login.url));
    // The code box lives in the panel rather than a QuickInput. VS Code binds
    // Ctrl+V in its own inputs to a command that reads the clipboard through
    // navigator.clipboard.readText(), which Firefox does not grant to web pages
    // — so under code-server the paste silently did nothing and only
    // Ctrl+Shift+V (the browser's native paste) worked. Inside a webview the
    // keystroke is handled by the browser, exactly as it already is for pasting
    // images into the composer.
    this.post(entry, { type: 'loginPrompt', engine, loginId: login.loginId, name, url: login.url });
  }

  private async addAccountInteractively(
    entry: PanelEntry,
    renew?: string,
    engine: Engine = 'claude',
  ): Promise<void> {
    if (renew) {
      await this.startLoginFor(entry, renew, engine);
      return;
    }
    const words = SIGN_IN_WORDS[engine];
    const title = words.title;
    const DEFAULT_CHOICE = words.defaultChoice;
    const choice = await vscode.window.showQuickPick(
      [
        { label: DEFAULT_CHOICE, detail: words.defaultDetail },
        { label: 'New named account…', detail: words.namedDetail },
      ],
      { title, placeHolder: 'Which account?' },
    );
    if (!choice) return;

    let name = 'default';
    if (choice.label !== DEFAULT_CHOICE) {
      const typed = await vscode.window.showInputBox({
        title,
        prompt: 'Name for this account (used as its config folder name)',
        placeHolder: 'work',
        validateInput: (value) =>
          value === 'default'
            ? 'Pick "Default account" instead'
            : /^[a-z0-9-]+$/.test(value)
              ? undefined
              : 'Use lowercase letters, digits, and hyphens only',
      });
      if (!typed) return;
      name = typed;
    }

    await this.startLoginFor(entry, name, engine);
  }

  private postChips(entry: PanelEntry): void {
    this.post(entry, {
      type: 'attachments',
      items: entry.pendingAttachments.map((a) => ({
        kind: a.kind,
        label: a.kind === 'image' ? a.name : path.basename(a.path),
      })),
    });
  }

  private async attach(entry: PanelEntry, opts?: { full?: boolean }): Promise<void> {
    const client = this.client();
    if (!client) return;
    // A full re-read replaces the transcript in the webview; an incremental
    // re-attach after a reconnect must only append what was missed.
    const full = opts?.full === true || entry.lastSeq === 0;
    const result = await client.attach(
      entry.sessionId,
      full ? 0 : entry.lastSeq,
      entry.replayLimit,
    );
    entry.baseTitle = result.info.title;
    entry.panel.title =
      (result.info.status === 'running' ? '⧗ ' : '') + result.info.title;
    entry.cwd = result.info.cwd;
    // A reattach means the webview was re-created and lost its chip; force a
    // fresh post by clearing the dedupe key.
    entry.branchKey = undefined;
    this.watchBranch(entry);
    this.updateBranch(entry);
    if (result.events.length > 0) {
      entry.lastSeq = result.events[result.events.length - 1].seq + 1;
    }
    this.post(entry, {
      type: 'replay',
      info: result.info,
      events: result.events,
      fromSeq: entry.lastSeq,
      // Tells the webview to clear first, so a widened window doesn't
      // duplicate what is already rendered.
      reset: full,
      hasEarlier: result.hasEarlier === true,
    });
    // Model list is account-wide; fetch lazily and push to this panel.
    void client
      .listModels()
      .then((models) => {
        this.lastModels = models;
        this.post(entry, { type: 'models', models: this.mergedModels() });
      })
      .catch(() => undefined);
    this.sendGemini(entry, client);
    this.sendCodex(entry, client);
    // Same for the account list — fetched lazily rather than on every push.
    void client
      .listAccounts()
      .then((accounts) => {
        this.lastAccounts = accounts;
        this.post(entry, { type: 'accounts', accounts });
      })
      .catch(() => undefined);
  }

  /** Push this session's branch to its webview, but only when it changed. */
  private updateBranch(entry: PanelEntry): void {
    const cwd = entry.cwd;
    if (!cwd) return;
    const info = findGitDir(cwd);
      // Which worktrees this conversation is using is a question about
      // processes, not about git: the registry says a checkout exists, not that
      // anyone is in it. Sticky for the length of a turn, because an agent
      // between two commands has no process in its worktree for that moment and
      // must not vanish from the list and come back.
      const registered = info ? registeredWorktrees(info) : [];
      // Attributed, not merely occupied. Every session in a repository used to
      // list every other session's worktrees, because "someone is working here"
      // cannot tell two conversations apart. The daemon stamps its session id
      // onto the CLI it launches, so the processes inside a worktree say whose
      // it is; a worktree nobody claims is left to the session that is in it.
      const owners = dirsInUseBySession(registered.map((w) => w.path));
      for (const [dir, sessions] of owners) {
        // Strictly this session's. An untagged worktree -- a terminal someone
        // opened there, or work from a daemon older than the tag -- is somebody
        // else's business; showing it to everyone is the bug being fixed, and
        // showing it to nobody is merely a smaller list.
        if (sessions.has(entry.sessionId)) entry.worktreesThisTurn.add(dir);
      }
      const places = info ? workPlaces(info, cwd, entry.worktreesThisTurn) : [];
      const chip = chipLabel(places);
      // The list is part of the key: a subagent taking another worktree may
      // leave the chip's text alone, and the panel still has to hear about it.
      const key = [
        chip?.text ?? '',
        String(chip?.worktree ?? false),
        ...places.map((place) => `${place.name}@${place.branch ?? ''}`),
      ].join('|');
      if (entry.branchKey === key) return;
      entry.branchKey = key;
      this.post(entry, {
        type: 'branch',
        name: chip?.text ?? null,
        worktree: chip?.worktree ?? false,
        path: cwd,
        places,
      });
  }

  /**
   * Watch the HEAD of the session's *own* git dir — a worktree has its own, so
   * the chip follows that directory rather than the window's repository.
   */
  private watchBranch(entry: PanelEntry): void {
    entry.branchWatcher?.close();
    entry.branchWatcher = undefined;
    entry.registryWatcher?.close();
    entry.registryWatcher = undefined;
    const cwd = entry.cwd;
    if (!cwd) return;
    const info = findGitDir(cwd);
    if (!info) return;
    try {
      // The registry directory appears and disappears as worktrees come and go,
      // so watch the git dir itself rather than a path that may not exist yet.
      const registry = fs.watch(info.commonDir, () => {
        if (this.panels.get(entry.sessionId) === entry) this.updateBranch(entry);
      });
      registry.on('error', () => undefined);
      entry.registryWatcher = registry;
      const watcher = fs.watch(info.headFile, (eventType) => {
        if (this.panels.get(entry.sessionId) !== entry) return; // panel is gone
        this.updateBranch(entry);
        // git often replaces HEAD instead of writing in place, which kills the
        // watch; re-establish it so the chip keeps updating.
        if (eventType === 'rename') {
          setTimeout(() => {
            if (this.panels.get(entry.sessionId) === entry) this.watchBranch(entry);
          }, 50);
        }
      });
      watcher.on('error', () => undefined); // non-fatal: chip just stops updating
      entry.branchWatcher = watcher;
    } catch {
      // Same: the chip keeps its attach-time value.
    }
  }

  private post(entry: PanelEntry, message: unknown): void {
    const enriched = this.withImageUris(entry, message);
    if (entry.ready) void entry.panel.webview.postMessage(enriched);
    else entry.queue.push(enriched);
  }

  /**
   * Attach a path -> webview-URI map for any previewable image in this message.
   *
   * Done here rather than at each call site because a missed site would break
   * previews only on replay — i.e. only after a reload, the case users actually
   * hit. The webview cannot build these URIs itself (asWebviewUri is host-side),
   * and only paths that exist and are within a permitted root get an entry, so
   * the renderer can treat "present in the map" as "safe to show".
   */
  private withImageUris(entry: PanelEntry, message: unknown): unknown {
    if (!message || typeof message !== 'object') return message;
    const paths = collectImagePaths(message);
    if (paths.size === 0) return message;
    const imageUris: Record<string, string> = {};
    for (const p of paths) {
      // A URL needs no translation: it is already something the webview can
      // fetch, and there is no local file to size-check or find missing.
      if (p.startsWith('https://')) {
        imageUris[p] = p;
        continue;
      }
      try {
        const stat = fs.statSync(p);
        if (!stat.isFile() || stat.size > MAX_PREVIEW_BYTES) continue;
        imageUris[p] = entry.panel.webview.asWebviewUri(vscode.Uri.file(p)).toString();
      } catch {
        // not readable from here (or gone) — simply no preview
      }
    }
    const downloads = this.downloadsIn(message);
    if (Object.keys(imageUris).length === 0 && Object.keys(downloads).length === 0) return message;
    const enriched = { ...(message as Record<string, unknown>) };
    if (Object.keys(imageUris).length > 0) enriched.imageUris = imageUris;
    if (Object.keys(downloads).length > 0) enriched.downloads = downloads;
    return enriched;
  }

  /**
   * Downloadable files this message mentions: name and size, no URL.
   *
   * The URL is minted when the button is pressed and dies on use, so putting
   * one here would mean a fresh token in every replayed message and a pile of
   * live grants for files nobody asked for.
   */
  private downloadsIn(message: unknown): Record<string, { name: string; size: number }> {
    const out: Record<string, { name: string; size: number }> = {};
    for (const p of collectDownloadPaths(message)) {
      try {
        const stat = fs.statSync(p);
        if (!stat.isFile()) continue;
        out[p] = { name: path.basename(p), size: stat.size };
      } catch {
        // Not there, or not readable from here: no button, and the path stays
        // the plain text it already was.
      }
    }
    return out;
  }

  private html(webview: vscode.Webview, sessionId: string): string {
    // All CSS/JS is inlined: external webview resources go through
    // code-server's client-side service worker, which proved flaky on mobile
    // (blank, unstyled panels when it goes stale). Inline content cannot fail
    // to load. Verified: none of these files contain "</script>".
    const media = (...parts: string[]): string =>
      fs.readFileSync(path.join(this.context.extensionPath, 'media', ...parts), 'utf8');
    const inlineCss = media('chat.css');
    const inlineJs = [
      media('vendor', 'marked.js'),
      media('vendor', 'purify.min.js'),
      media('streamingMarkdown.js'),
      media('chat.js'),
    ];
    const nonce = Math.random().toString(36).slice(2);
    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <!-- img-src and media-src were missing, so every preview was blocked and fell
       back to a plain link through the img error handler: the feature looked
       implemented and had never once drawn a picture. blob: covers uploads
       rendered before they reach disk. -->
  <meta http-equiv="Content-Security-Policy"
        content="default-src 'none'; img-src ${webview.cspSource} https: blob: data:; media-src ${webview.cspSource} https: blob:; connect-src ${webview.cspSource}; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}';">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <style nonce="${nonce}">${inlineCss}</style>
  <title>Claude</title>
</head>
<body data-session-id="${sessionId}">
  <div id="prompt-bar" title="Jump to where this exchange started" hidden></div>
  <main id="messages"><div id="thread"></div></main>
  <div id="pinned" hidden></div>
  <footer id="composer">
    <div id="input-box">
      <div id="chips" hidden></div>
      <div id="input" contenteditable="true" role="textbox" aria-multiline="true" aria-label="Message Claude" data-placeholder="Message Claude…" spellcheck="true"></div>
      <div id="composer-row">
        <button id="attach" class="icon-btn" title="Attach files">+</button>
        <button id="model-pill" class="pill" title="Model and reasoning effort">
          <span id="model-pill-label">default</span>
        </button>
        <button id="context-ring" class="ring-btn" title="Context usage" hidden>
          <svg viewBox="0 0 20 20" width="18" height="18">
            <circle class="ring-bg" cx="10" cy="10" r="7.5" fill="none" stroke-width="2.5"/>
            <circle class="ring-fg" cx="10" cy="10" r="7.5" fill="none" stroke-width="2.5"
                    stroke-dasharray="47.1" stroke-dashoffset="47.1"
                    transform="rotate(-90 10 10)"/>
          </svg>
        </button>
        <span id="branch-chip" class="branch-chip" hidden></span>
        <span class="flex-spacer"></span>
        <button id="agents-chip" class="agents-chip" hidden title="Subagents working">
          <span class="agents-dot"></span><span id="agents-count">0</span>
        </button>
        <button id="perm-toggle" class="pill" title="Toggle bypass permissions">
          <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true"><path fill="currentColor" d="M8 1 2.5 3v4.1c0 3.3 2.3 6.4 5.5 7.4 3.2-1 5.5-4.1 5.5-7.4V3L8 1zm0 1.6 4 1.5v3c0 2.6-1.7 5-4 5.9-2.3-.9-4-3.3-4-5.9v-3l4-1.5z"/></svg>
          <span>Bypass permissions</span>
        </button>
        <button id="send" class="send-btn" title="Send (Enter)">
          <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path fill="currentColor" d="M8 2.5 3 7.6l1 1 3.3-3.4V13.5h1.4V5.2L12 8.6l1-1L8 2.5z"/></svg>
        </button>
      </div>
    </div>
  </footer>
  ${inlineJs.map((code) => `<script nonce="${nonce}">${code}</script>`).join('\n  ')}
</body>
</html>`;
  }
}

/** What the sign-in pickers say for each engine. */
const SIGN_IN_WORDS: Record<Engine, { title: string; defaultChoice: string; defaultDetail: string; namedDetail: string }> = {
  claude: {
    title: 'Sign in to Claude',
    defaultChoice: 'Default account  (~/.claude)',
    defaultDetail: 'The account Claude Code itself uses on this machine',
    namedDetail: 'A separate login, kept under ~/.claude-accounts',
  },
  gemini: {
    title: 'Sign in to Gemini',
    defaultChoice: 'Default account  (~/.gemini)',
    defaultDetail: 'The Google account Antigravity itself uses on this machine',
    namedDetail: 'A separate Google login, kept under ~/.gemini-accounts',
  },
  codex: {
    title: 'Sign in to Codex',
    defaultChoice: 'Default account  (~/.codex)',
    defaultDetail: 'The ChatGPT account Codex itself uses on this machine',
    namedDetail: 'A separate ChatGPT login, kept under ~/.codex-accounts',
  },
};

function isEngine(value: unknown): value is Engine {
  return value === 'claude' || value === 'gemini' || value === 'codex';
}

/** A reserve the panel picked from its fixed choices (Off, 50 %, 70 %), or undefined when it is not one. */
function reservePercent(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 90 ? value : undefined;
}

/** A custom reserve, 1-90 %, typed by hand; undefined when dismissed. */
async function askReservePercent(name: string, current: unknown): Promise<number | undefined> {
  const typed = await vscode.window.showInputBox({
    title: `Codex reserve on "${name}"`,
    prompt: 'Share of the plan to keep unused, 1-90 %. At 100 minus it, chats move to an account with room.',
    value: typeof current === 'number' && current > 0 ? String(current) : '',
    validateInput: (value) => (/^\d+$/.test(value.trim()) && Number(value) >= 1 && Number(value) <= 90
      ? undefined
      : 'A whole number from 1 to 90'),
  });
  if (typed === undefined) return undefined;
  const n = Number(typed.trim());
  return Number.isInteger(n) && n >= 1 && n <= 90 ? n : undefined;
}

/** Codex accounts as the picker shows them: each with its limit label and whether it is used up. */
export function codexAccountsForPanel(
  accounts: CodexAccountInfo[],
  now: number = Date.now(),
): Array<CodexAccountInfo & { usageLabel: string | null; exhausted: boolean }> {
  return accounts.map((account) => ({
    ...account,
    usageLabel: formatCodexAccountUsage(account.lastUsage ?? null, now, account.active),
    exhausted: isCodexLimitExhausted(account.lastUsage?.limits),
  }));
}

/** Whether Codex can take a chat, and the label beside it in the engine menu. */
export function codexSummary(
  accounts: CodexAccountInfo[],
  status: { installed: boolean; signedIn: boolean; limits: CodexLimit[] } | null,
  installedBefore: boolean,
): { ready: boolean; installed: boolean; quotaLabel?: string; exhausted: boolean } {
  const ready = Boolean((status?.installed && status?.signedIn) || accounts.some((a) => a.signedIn));
  const activeAcc = accounts.find((a) => a.active && a.signedIn) ?? accounts.find((a) => a.signedIn);
  const limits = activeAcc?.lastUsage?.limits ?? status?.limits;
  const quotaLabel = formatCodexLimitCompact(limits);
  return {
    ready,
    installed: installedBefore || ready || status?.installed === true,
    ...(quotaLabel ? { quotaLabel } : {}),
    exhausted: isCodexLimitExhausted(limits),
  };
}
