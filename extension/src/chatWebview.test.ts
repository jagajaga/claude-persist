import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';

// jsdom gives the webview client (extension/media/chat.js) a real DOM to run
// against — the only way to exercise its ~1200 lines of branching logic
// outside a live VS Code webview, where every user-visible bug in recent
// releases actually lived. This file is the one place in the compiled
// extension host allowed to require() a bare, dev-only package — see the
// named exception in packaging.test.ts for why that's safe.
const { JSDOM } = require('jsdom') as {
  JSDOM: new (
    html: string,
    options?: Record<string, unknown>,
  ) => { window: JsdomWindow };
};

// Minimal shape of what we touch on the jsdom window; jsdom ships no types
// of its own, this project's tsconfig has no "dom" lib (extension-host code
// has no business referencing browser globals), and this file intentionally
// avoids pulling in @types/jsdom or the dom lib for one test file's sake —
// hence `any`/`DomNode` stand-ins instead of real DOM interfaces below.
type DomNode = any; // eslint-disable-line @typescript-eslint/no-explicit-any

interface JsdomWindow {
  document: DomNode;
  Element: {
    prototype: {
      scrollIntoView: (...args: unknown[]) => void;
      getBoundingClientRect: (...args: unknown[]) => unknown;
    };
  };
  MessageEvent: new (type: string, init: { data: unknown }) => DomNode;
  /** Touch events are hand-built: jsdom ships no TouchEvent. */
  Event: new (type: string, init?: Record<string, unknown>) => DomNode;
  MouseEvent: new (type: string, init?: Record<string, unknown>) => DomNode;
  KeyboardEvent: new (type: string, init?: Record<string, unknown>) => DomNode;
  setTimeout: (cb: () => void, ms: number) => unknown;
  dispatchEvent: (event: DomNode) => boolean;
  acquireVsCodeApi?: () => unknown;
  IntersectionObserver?: unknown;
  navigator: { onLine: boolean };
  /** Stubbed per harness: chat.js asks it whether this is a touch device. */
  matchMedia: (query: string) => DomNode;
  /** jsdom has no visual viewport; the soft-keyboard fit needs one. */
  visualViewport?: DomNode;
  /** jsdom implements neither; a clip preview fetches its bytes and plays a blob. */
  fetch?: DomNode;
  URL: { createObjectURL?: (blob: unknown) => string };
  innerHeight: number;
  EventTarget: new () => DomNode;
  Date: { now: () => number };
  close(): void;
}

/**
 * Every harness holds a live jsdom window, and `pretendToBeVisual` keeps a
 * requestAnimationFrame loop running in each one. Left open they hold the
 * event loop up and node:test never exits, so close them all at the end
 * rather than relying on each test to remember.
 */
const openHarnesses: Array<{ close(): void }> = [];
after(() => {
  for (const harness of openHarnesses) {
    try {
      harness.close();
    } catch {
      // already closed by a test that cleaned up after itself
    }
  }
});

const MEDIA_DIR = path.join(__dirname, '../media');
const CHAT_JS = fs.readFileSync(path.join(MEDIA_DIR, 'chat.js'), 'utf8');
const STREAMING_MARKDOWN_JS = fs.readFileSync(
  path.join(MEDIA_DIR, 'streamingMarkdown.js'),
  'utf8',
);

/**
 * The DOM skeleton chat.js expects, mirroring the ids/structure built by
 * ChatPanelManager.html() in chatPanel.ts (#messages, #thread, #input, #send,
 * #perm-toggle, #attach, #chips, #context-ring [+ its .ring-fg circle],
 * #model-pill, #model-pill-label, #prompt-bar, #branch-chip, #composer,
 * #composer-row). chat.js reads all of these by id at load time, several of
 * them synchronously in top-level addEventListener calls, so a missing id
 * throws before a single event can be dispatched.
 *
 * Real markdown rendering (marked + DOMPurify, vendored) is deliberately NOT
 * loaded here. renderMarkdown() has a documented, already-exercised fallback
 * (plain <pre><code>) for when those globals are absent, and every behaviour
 * this harness checks — replay anchoring/reset, the result meta line,
 * streaming preview supersession, load-earlier — is about *which* text lands
 * *where* in the DOM, never about markdown fidelity. Skipping the vendored
 * libs keeps the jsdom environment smaller and avoids DOMPurify's own DOM-API
 * assumptions becoming a second thing under test.
 */
function domHtml(sessionId: string): string {
  return `<!DOCTYPE html>
<html>
<body data-session-id="${sessionId}">
  <div id="prompt-bar" hidden></div>
  <main id="messages"><div id="thread"></div><div id="pinned" hidden></div></main>
  <footer id="composer">
    <div id="input-box">
      <div id="chips" hidden></div>
      <div id="input" contenteditable="true" role="textbox" data-placeholder="Message Claude…"></div>
      <div id="composer-row">
        <button id="attach"></button>
        <button id="model-pill"><span id="model-pill-label">default</span></button>
        <button id="context-ring" hidden>
          <svg viewBox="0 0 20 20" width="18" height="18">
            <circle class="ring-bg" cx="10" cy="10" r="7.5" fill="none" stroke-width="2.5"/>
            <circle class="ring-fg" cx="10" cy="10" r="7.5" fill="none" stroke-width="2.5"
                    stroke-dasharray="47.1" stroke-dashoffset="47.1"/>
          </svg>
        </button>
        <span id="branch-chip" hidden></span>
        <button id="agents-chip" hidden><span id="agents-count">0</span></button><button id="perm-toggle"><span>Bypass permissions</span></button>
        <button id="send"></button>
      </div>
    </div>
  </footer>
</body>
</html>`;
}

interface Harness {
  window: JsdomWindow;
  document: DomNode;
  /** Every vscode.postMessage(...) call the client made, in order. */
  posted: Record<string, unknown>[];
  /** Every element scrollIntoView() was called on, in call order. */
  scrollIntoViewCalls: DomNode[];
  /** Simulates a message posted from the extension host into the webview. */
  send(message: Record<string, unknown>): void;
  /** Lets requestAnimationFrame-scheduled preview rendering run one tick. */
  flush(): Promise<void>;
  /**
   * Tears down the jsdom window. Called for every harness by the global
   * after() hook; a test only needs it directly when it wants the window gone
   * before the suite ends.
   */
  close(): void;
}

let nextSeq = 0;
/** Wraps a raw client event as the persisted-event shape the protocol uses. */
function persisted(event: Record<string, unknown>, ts?: number) {
  return { seq: nextSeq++, ts: ts ?? Date.now(), event };
}
/** The shape a single live 'event' message carries (see handleEvent). */
function liveEvent(event: Record<string, unknown>, ts?: number) {
  return { type: 'event', event: persisted(event, ts) };
}

function createHarness(
  sessionId = 'harness-session',
  opts: { coarsePointer?: boolean } = {},
): Harness {
  const dom = new JSDOM(domHtml(sessionId), {
    runScripts: 'dangerously',
    pretendToBeVisual: true, // polyfills requestAnimationFrame/cancelAnimationFrame
  });
  const { window } = dom;

  const posted: Record<string, unknown>[] = [];
  window.acquireVsCodeApi = () => ({
    postMessage: (msg: Record<string, unknown>) => posted.push(msg),
    setState: () => undefined,
    getState: () => undefined,
  });

  // Two browser APIs jsdom does not implement, needed only because chat.js
  // touches them itself — an IntersectionObserver is constructed at the top
  // level (throws immediately if the constructor is missing), and
  // scrollIntoView is called on the replay anchor element. Neither is part
  // of the behaviour under test; both are stand-ins for "the browser did
  // something here" that we assert on directly where relevant.
  window.IntersectionObserver = class {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  };
  // jsdom lays nothing out — every getBoundingClientRect() is all zeros. The
  // prompt bar picks the exchange you are in by comparing box tops against the
  // viewport top, so tests state the geometry via data-top and this reads it
  // back. Elements without one sit at 0, which puts #messages' viewport top at
  // 0 and makes an unpositioned box "at the top" by default.
  window.Element.prototype.getBoundingClientRect = function (this: DomNode) {
    const top = Number(this.dataset?.top ?? 0);
    const height = Number(this.dataset?.height ?? 0);
    // The horizontal pair matters only to pinch-zoom, which zooms about the
    // box's own centre and so has to know where the box actually is.
    const left = Number(this.dataset?.left ?? 0);
    const width = Number(this.dataset?.width ?? 0);
    return { top, bottom: top + height, left, right: left + width, width, height, x: left, y: top };
  };
  const scrollIntoViewCalls: DomNode[] = [];
  window.Element.prototype.scrollIntoView = function (this: DomNode): void {
    scrollIntoViewCalls.push(this);
  };

  const runScript = (code: string) => {
    const script = window.document.createElement('script');
    script.textContent = code;
    window.document.body.appendChild(script);
  };
  // jsdom implements no visual viewport, and the soft-keyboard fit is entirely
  // about the difference between it and the frame's own height. An EventTarget
  // with the two numbers on it is all chat.js reads.
  const viewport = new window.EventTarget() as DomNode;
  viewport.height = window.innerHeight;
  viewport.offsetTop = 0;
  window.visualViewport = viewport;

  // chat.js asks '(pointer: coarse)' to tell a phone from a desktop, which
  // decides whether Enter sends or makes a new line. jsdom's matchMedia answers
  // false to everything, so the device has to be stated here.
  window.matchMedia = (query: string) => ({
    matches: opts.coarsePointer === true && query.includes('coarse'),
    media: query,
    onchange: null,
    addListener: () => undefined,
    removeListener: () => undefined,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    dispatchEvent: () => false,
  });

  runScript(STREAMING_MARKDOWN_JS);
  runScript(CHAT_JS);

  const harness: Harness = {
    window,
    document: window.document,
    posted,
    scrollIntoViewCalls,
    send(message: Record<string, unknown>) {
      window.dispatchEvent(new window.MessageEvent('message', { data: message }));
    },
    flush() {
      return new Promise((resolve) => window.setTimeout(resolve, 20));
    },
    close() {
      dom.window.close();
    },
  };
  openHarnesses.push(harness);
  return harness;
}

// ---------------------------------------------------------------------------
// 1 & 2. Replay: reset clears (no duplication) and anchors on the old top
// message rather than jumping to the newest, when a "load earlier" widens
// the window.
// ---------------------------------------------------------------------------

test('replay: reset=true clears the thread so a re-replay does not duplicate', () => {
  const h = createHarness();
  const events = [
    persisted({ type: 'user_message', text: 'first' }),
    persisted({ type: 'user_message', text: 'second' }),
  ];
  h.send({ type: 'replay', reset: true, hasEarlier: false, events, info: {} });
  assert.equal(h.document.querySelectorAll('#thread > .user-msg').length, 2);

  // A genuine re-replay of the exact same window (e.g. a reconnect) must
  // clear first, not append on top of what's already rendered.
  h.send({ type: 'replay', reset: true, hasEarlier: false, events, info: {} });
  assert.equal(
    h.document.querySelectorAll('#thread > .user-msg').length,
    2,
    'reset replay duplicated the thread instead of clearing it first',
  );
});

test('replay: reset=false appends instead of clearing', () => {
  const h = createHarness();
  const first = [persisted({ type: 'user_message', text: 'first' })];
  h.send({ type: 'replay', reset: true, hasEarlier: false, events: first, info: {} });
  assert.equal(h.document.querySelectorAll('#thread > .user-msg').length, 1);

  const more = [persisted({ type: 'user_message', text: 'second' })];
  h.send({ type: 'replay', reset: false, hasEarlier: false, events: more, info: {} });
  const boxes = h.document.querySelectorAll('#thread > .user-msg');
  assert.equal(boxes.length, 2, 'reset=false must append, not clear');
  assert.equal(boxes[0].textContent, 'first');
  assert.equal(boxes[1].textContent, 'second');
});

test('replay: widening via "load earlier" anchors on the previous top message', () => {
  const h = createHarness();

  // Initial window: three messages, the oldest of which is the current top.
  const initial = [
    persisted({ type: 'user_message', text: 'top of window' }),
    persisted({ type: 'user_message', text: 'middle' }),
    persisted({ type: 'user_message', text: 'newest' }),
  ];
  h.send({ type: 'replay', reset: true, hasEarlier: true, events: initial, info: {} });
  assert.ok(h.document.querySelector('.load-earlier button'), 'expected a load-earlier button');

  // Click "Load earlier messages" — this is what records the anchor
  // (firstRenderedSeq) and asks the host to re-attach with a wider window.
  const loadBtn = h.document.querySelector('.load-earlier button') as DomNode;
  loadBtn.click();
  assert.ok(
    h.posted.some((m) => m.type === 'loadEarlier'),
    'clicking load-earlier must post {type: loadEarlier}',
  );

  // The widened replay re-sends from the top: two new older messages, plus
  // the same three as before (same seq/text) — a real reconnect-and-widen.
  const widened = [
    persisted({ type: 'user_message', text: 'older 2' }),
    persisted({ type: 'user_message', text: 'older 1' }),
    { ...initial[0] }, // same seq as the anchor
    { ...initial[1] },
    { ...initial[2] },
  ];
  h.send({ type: 'replay', reset: true, hasEarlier: false, events: widened, info: {} });

  const boxes = h.document.querySelectorAll('#thread > .user-msg');
  assert.equal(boxes.length, 5, 'widened replay should show all five messages, no duplicates');

  // Observable consequence of anchoring: scrollIntoView must be called
  // exactly once, on the element holding the text that used to be on top —
  // not on the newest message, and not left to the "scroll to bottom"
  // default a plain reset would otherwise take.
  assert.equal(h.scrollIntoViewCalls.length, 1, 'expected exactly one scrollIntoView call');
  assert.equal(h.scrollIntoViewCalls[0].textContent, 'top of window');
});

// ---------------------------------------------------------------------------
// 3. Result meta line: HH:mm · duration · tokens, degrading correctly.
// ---------------------------------------------------------------------------

function expectedClock(ts: number): string {
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

test('result meta line: full form is "HH:mm · duration · tokens"', () => {
  const h = createHarness();
  const ts = Date.UTC(2026, 0, 15, 9, 30);
  h.send(liveEvent({ type: 'result', durationMs: 1500, turnTokens: 2500 }, ts));
  const meta = h.document.querySelector('.meta');
  assert.equal(meta?.textContent, `${expectedClock(ts)} · 1.5s · 2.5k tokens`);
});

test('result meta line: missing timestamp renders no time (never 1970)', () => {
  const h = createHarness();
  // Built by hand rather than via liveEvent()/persisted(): those default a
  // missing ts to Date.now(), which is exactly the "always has a real
  // timestamp" case already covered above — this test needs the `ts` key
  // genuinely absent, as a malformed or pre-timestamp event might send it.
  h.send({
    type: 'event',
    event: { seq: nextSeq++, event: { type: 'result', durationMs: 1500, turnTokens: 2500 } },
  });
  const meta = h.document.querySelector('.meta');
  assert.equal(meta?.textContent, '1.5s · 2.5k tokens');
});

test('result meta line: a zero timestamp renders no time (never 1970)', () => {
  const h = createHarness();
  h.send(liveEvent({ type: 'result', durationMs: 1500, turnTokens: 2500 }, 0));
  const meta = h.document.querySelector('.meta');
  assert.equal(meta?.textContent, '1.5s · 2.5k tokens');
});

test('result meta line: missing duration and tokens leaves just the time', () => {
  const h = createHarness();
  const ts = Date.UTC(2026, 0, 15, 14, 5);
  h.send(liveEvent({ type: 'result' }, ts));
  const meta = h.document.querySelector('.meta');
  assert.equal(meta?.textContent, expectedClock(ts));
});

test('result meta line: nothing at all falls back to "done"', () => {
  const h = createHarness();
  h.send(liveEvent({ type: 'result' }, 0));
  const meta = h.document.querySelector('.meta');
  assert.equal(meta?.textContent, 'done');
});

// ---------------------------------------------------------------------------
// 4. Streaming previews: progressive rendering, and assistant_text supersedes
// every preview fragment, including ones stranded above a tool card.
// ---------------------------------------------------------------------------

test('streaming preview: delta text renders progressively', async () => {
  const h = createHarness();
  h.send({ type: 'delta', text: 'Hello ' });
  await h.flush();
  let tail = h.document.querySelector('.assistant.streaming .tail');
  assert.equal(tail?.textContent, 'Hello ');

  h.send({ type: 'delta', text: 'world' });
  await h.flush();
  tail = h.document.querySelector('.assistant.streaming .tail');
  assert.equal(tail?.textContent, 'Hello world');
});

test('streaming preview: assistant_text supersedes every preview, even one stranded above a tool card', async () => {
  const h = createHarness();

  // First streaming burst.
  h.send({ type: 'delta', text: 'Part one ' });
  await h.flush();
  assert.ok(h.document.querySelector('.assistant.streaming'));

  // A tool call arrives mid-turn: this ends the CSS "streaming" state but,
  // per chat.js's own comment, does not itself remove the preview node — it
  // stays in the DOM (and in previewEls) until something supersedes it.
  h.send(liveEvent({ type: 'tool_use', toolName: 'Bash', input: { command: 'ls' }, toolUseId: 't1' }));
  assert.ok(h.document.querySelector('.tool-card'));

  // A second streaming burst starts a brand-new preview node — now there are
  // two preview fragments alive, one of them orphaned above the tool card.
  h.send({ type: 'delta', text: 'Part two' });
  await h.flush();
  assert.equal(h.document.querySelectorAll('.assistant.streaming').length, 1);

  // The authoritative block arrives and must drop BOTH preview fragments,
  // leaving exactly one final assistant block behind.
  h.send(liveEvent({ type: 'assistant_text', text: 'final answer' }));

  assert.equal(
    h.document.querySelectorAll('.streaming').length,
    0,
    'no preview fragment should survive an assistant_text event',
  );
  const finals = h.document.querySelectorAll('#thread > .assistant');
  assert.equal(finals.length, 1, 'expected exactly one final assistant block, nothing stranded');
  assert.equal(finals[0].textContent?.trim(), 'final answer');
});

// ---------------------------------------------------------------------------
// 5. Load earlier: only appears when hasEarlier is true; posts loadEarlier.
// ---------------------------------------------------------------------------

test('load earlier: absent when hasEarlier is false', () => {
  const h = createHarness();
  h.send({
    type: 'replay',
    reset: true,
    hasEarlier: false,
    events: [persisted({ type: 'user_message', text: 'hi' })],
    info: {},
  });
  assert.equal(h.document.querySelector('.load-earlier'), null);
});

test('load earlier: present when hasEarlier is true, and clicking posts loadEarlier', () => {
  const h = createHarness();
  h.send({
    type: 'replay',
    reset: true,
    hasEarlier: true,
    events: [persisted({ type: 'user_message', text: 'hi' })],
    info: {},
  });
  const btn = h.document.querySelector('.load-earlier button') as DomNode;
  assert.ok(btn, 'expected a "Load earlier messages" button');
  assert.equal(btn?.textContent, 'Load earlier messages');

  btn?.click();
  // Not assert.deepEqual: the posted object is a plain object literal
  // created inside chat.js's own execution realm (the jsdom vm sandbox), so
  // it has a different Object.prototype than one built here — structurally
  // identical but not strict-equal, which deepStrictEqual (assert/strict)
  // would reject. Compare the field, not object identity.
  const loadEarlierMessages = h.posted.filter((m) => m.type === 'loadEarlier');
  assert.equal(loadEarlierMessages.length, 1);
  assert.equal(Object.keys(loadEarlierMessages[0]).length, 1);
});

test('working row shows when the running turn started', () => {
  const h = createHarness();
  const startedAt = new Date(2026, 6, 31, 14, 32).getTime();
  h.send({ type: 'replay', reset: true, events: [], info: { status: 'idle', permissionMode: 'default' } });
  h.send(liveEvent({ type: 'status', status: 'running' }, startedAt));

  const since = h.document.querySelector('.working-row .working-since');
  assert.ok(since, 'running turn must show a time readout');
  // Start time first, elapsed after it: "when" then "how long".
  assert.match(since.textContent, new RegExp(`^${expectedClock(startedAt)} · \\d`));
});

test('working row readout disappears once the turn ends', () => {
  const h = createHarness();
  h.send({ type: 'replay', reset: true, events: [], info: { status: 'idle', permissionMode: 'default' } });
  h.send(liveEvent({ type: 'status', status: 'running' }, Date.now()));
  assert.ok(h.document.querySelector('.working-row'), 'row present while running');

  h.send(liveEvent({ type: 'status', status: 'idle' }, Date.now()));
  assert.equal(h.document.querySelector('.working-row'), null, 'row gone once idle');
});

test('a later status event does not restart the elapsed clock', () => {
  const h = createHarness();
  const startedAt = new Date(2026, 6, 31, 9, 5).getTime();
  h.send({ type: 'replay', reset: true, events: [], info: { status: 'idle', permissionMode: 'default' } });
  h.send(liveEvent({ type: 'status', status: 'running' }, startedAt));
  // A second running status mid-turn (detail update) must keep the original
  // start time, or a stuck turn would look like it just began.
  h.send(liveEvent({ type: 'status', status: 'running' }, startedAt + 120000));

  const since = h.document.querySelector('.working-row .working-since');
  assert.match(since.textContent, new RegExp(`^${expectedClock(startedAt)} · `));
});

// ---------------------------------------------------------------------------
// Connection indicator. The webview must decide this itself: if the browser
// loses code-server, no host message can reach it to say so.
// ---------------------------------------------------------------------------

/** Force jsdom's document.visibilityState, which is otherwise read-only. */
function setVisibility(h: Harness, state: 'visible' | 'hidden'): void {
  Object.defineProperty(h.document, 'visibilityState', {
    configurable: true,
    get: () => state,
  });
}

/** Run code inside the jsdom realm, where chat.js lives. */
function evalInWindow(h: Harness, code: string): void {
  const script = h.document.createElement('script');
  script.textContent = code;
  h.document.body.appendChild(script);
}

/** Pin Date.now inside the window so staleness can be reached instantly. */
function freezeClock(h: Harness, at: number): void {
  evalInWindow(h, `Date.now = function () { return ${at}; };`);
}

/** Same for navigator.onLine — a getter, so plain assignment is a no-op. */
function setOnline(h: Harness, online: boolean): void {
  Object.defineProperty(h.window.navigator, 'onLine', {
    configurable: true,
    get: () => online,
  });
}

test('connection: a pong keeps the perimeter hidden', () => {
  const h = createHarness();
  h.send({ type: 'pong', daemon: true, indicator: true });
  const veil = h.document.querySelector('.offline-veil');
  assert.ok(veil, 'the indicator element must exist');
  assert.equal(veil.hidden, true, 'a healthy round trip shows nothing');
  h.close();
});

test('connection: the client probes rather than waiting to be told', () => {
  const h = createHarness();
  // Nothing can reach a webview whose socket died, so it has to ask.
  assert.ok(
    h.posted.some((m) => m.type === 'ping'),
    'client must send its own heartbeat',
  );
  h.close();
});

test('connection: the daemon being down raises the perimeter', () => {
  const h = createHarness();
  h.send({ type: 'pong', daemon: false, indicator: true });
  assert.equal(h.document.querySelector('.offline-veil').hidden, false);
  // ...and recovers on its own once the daemon is back.
  h.send({ type: 'pong', daemon: true, indicator: true });
  assert.equal(h.document.querySelector('.offline-veil').hidden, true);
  h.close();
});

test('connection: going offline raises the perimeter immediately', () => {
  const h = createHarness();
  h.send({ type: 'pong', daemon: true, indicator: true });
  setOnline(h, false);
  h.window.dispatchEvent(new h.window.MessageEvent('offline', { data: null }));
  assert.equal(
    h.document.querySelector('.offline-veil').hidden,
    false,
    'no need to wait out a heartbeat when the browser already knows',
  );
  h.close();
});

test('connection: a hidden tab is never called disconnected', () => {
  const h = createHarness();
  h.send({ type: 'pong', daemon: true, indicator: true });

  // Push the clock well past the staleness window. Without this the test
  // proves nothing: `stale` would be false whatever the visibility guard did.
  // Stub the clock *inside* the window: chat.js runs in jsdom's realm, and
  // assigning h.window.Date.now from out here does not reach it.
  freezeClock(h, Date.now() + 60_000);

  // Backgrounded tabs get their timers throttled, so silence there proves
  // nothing — this is the false positive that makes naive heartbeats useless
  // on a phone.
  setVisibility(h, 'hidden');
  h.document.dispatchEvent(new h.window.MessageEvent('visibilitychange', { data: null }));
  assert.equal(
    h.document.querySelector('.offline-veil').hidden,
    true,
    'a throttled background tab must not be reported as disconnected',
  );

  h.close();
});

test('connection: the setting suppresses the perimeter entirely', () => {
  const h = createHarness();
  h.send({ type: 'connectionIndicator', enabled: false });
  h.send({ type: 'pong', daemon: false, indicator: false });
  assert.equal(
    h.document.querySelector('.offline-veil').hidden,
    true,
    'opting out must win even when genuinely disconnected',
  );
  h.close();
});

// ---------- image previews --------------------------------------------------

/**
 * The host vouches for a path by putting it in `imageUris`; only paths that
 * exist and sit under a permitted localResourceRoot get an entry. So the
 * renderer treats "in the map" as "safe to show" and everything else stays a
 * plain link — these tests pin both halves of that contract.
 */
const SHOT = '/tmp/shot.png';
const SHOT_URI = 'https://file%2B.vscode-resource/tmp/shot.png';

test('image attachment renders a clickable thumbnail, not a text chip', () => {
  const h = createHarness();
  h.send({
    type: 'replay',
    reset: true,
    hasEarlier: false,
    info: {},
    imageUris: { [SHOT]: SHOT_URI },
    events: [
      persisted({
        type: 'user_message',
        text: 'look at this',
        attachments: [{ kind: 'image', label: 'shot.png', path: SHOT, mediaType: 'image/png' }],
      }),
    ],
  });
  const img = h.document.querySelector('#thread .img-thumb img');
  assert.ok(img, 'expected a thumbnail for an image attachment');
  assert.equal(img.getAttribute('src'), SHOT_URI);
});

test('an image path mentioned in message text becomes a thumbnail', () => {
  const h = createHarness();
  h.send({
    type: 'replay',
    reset: true,
    hasEarlier: false,
    info: {},
    imageUris: { [SHOT]: SHOT_URI },
    events: [persisted({ type: 'user_message', text: `look at ${SHOT} please` })],
  });
  const img = h.document.querySelector('#thread .img-thumb img');
  assert.ok(img, 'expected an inline preview for an image path in text');
  assert.equal(img.getAttribute('src'), SHOT_URI);
  // The surrounding words survive; only the path itself is replaced.
  assert.match(h.document.querySelector('#thread .user-msg').textContent, /look at/);
});

/**
 * Deliberate: a path inside a code block is being displayed as text on purpose,
 * and swapping it for an image would mangle the listing. (This harness renders
 * without marked, so all markdown text lands in a <pre> — which is exactly the
 * node type this exclusion targets.)
 */
test('an image path inside a code block is left as text', () => {
  const h = createHarness();
  h.send({
    type: 'replay',
    reset: true,
    hasEarlier: false,
    info: {},
    imageUris: { [SHOT]: SHOT_URI },
    events: [persisted({ type: 'assistant_text', text: `cp ${SHOT} /backup/` })],
  });
  assert.equal(h.document.querySelector('#thread .img-thumb'), null);
  assert.match(h.document.querySelector('#thread pre').textContent, /shot\.png/);
});

test('a path the host did not vouch for stays a plain link', () => {
  const h = createHarness();
  h.send({
    type: 'replay',
    reset: true,
    hasEarlier: false,
    info: {},
    // No imageUris at all: unreadable, too large, or outside a permitted root.
    events: [
      persisted({
        type: 'user_message',
        text: 'x',
        attachments: [{ kind: 'file', label: '/tmp/secret.png', path: '/tmp/secret.png' }],
      }),
    ],
  });
  assert.equal(h.document.querySelector('#thread .img-thumb'), null);
  assert.ok(h.document.querySelector('#thread .chip'), 'expected the usual chip fallback');
});

test('non-image attachments are unaffected', () => {
  const h = createHarness();
  h.send({
    type: 'replay',
    reset: true,
    hasEarlier: false,
    info: {},
    imageUris: { [SHOT]: SHOT_URI },
    events: [
      persisted({
        type: 'user_message',
        text: 'x',
        attachments: [{ kind: 'file', label: '/tmp/notes.txt', path: '/tmp/notes.txt' }],
      }),
    ],
  });
  assert.equal(h.document.querySelector('#thread .img-thumb'), null);
});

test('clicking a thumbnail opens a lightbox, and Escape closes it', () => {
  const h = createHarness();
  h.send({
    type: 'replay',
    reset: true,
    hasEarlier: false,
    info: {},
    imageUris: { [SHOT]: SHOT_URI },
    events: [
      persisted({
        type: 'user_message',
        text: 'x',
        attachments: [{ kind: 'image', label: 'shot.png', path: SHOT, mediaType: 'image/png' }],
      }),
    ],
  });
  const thumb = h.document.querySelector('#thread .img-thumb');
  assert.ok(thumb);
  assert.equal(h.document.querySelector('.lightbox'), null);

  thumb.dispatchEvent(new h.window.MouseEvent('click', { bubbles: true }));
  const box = h.document.querySelector('.lightbox');
  assert.ok(box, 'clicking a thumbnail should open the lightbox');
  assert.equal(box.querySelector('img').getAttribute('src'), SHOT_URI);

  h.document.dispatchEvent(new h.window.KeyboardEvent('keydown', { key: 'Escape' }));
  assert.equal(h.document.querySelector('.lightbox'), null, 'Escape should dismiss it');
});

// ---------- sign-in card ----------------------------------------------------

/**
 * The code box is in the panel rather than a VS Code input box because Ctrl+V
 * does not paste in those under code-server: VS Code binds it to a command that
 * reads the clipboard through navigator.clipboard.readText(), which Firefox
 * refuses for web pages, so only Ctrl+Shift+V worked. A webview input is handled
 * by the browser itself.
 */
test('loginPrompt: renders a focusable code input in the panel', () => {
  const h = createHarness();
  h.send({ type: 'loginPrompt', loginId: 'abc', name: 'work', url: 'https://claude.com/x' });

  const input = h.document.querySelector('#thread .login-card .login-input');
  assert.ok(input, 'the code is entered in the webview, not a QuickInput');
  assert.equal(input.getAttribute('type'), 'password', 'a credential should be masked');
  assert.equal(h.document.activeElement, input, 'focused so the paste lands in it');
  assert.match(h.document.querySelector('.login-card').textContent, /work/);
});

test('loginPrompt: submitting sends the code to the host', () => {
  const h = createHarness();
  h.send({ type: 'loginPrompt', loginId: 'abc', name: 'work', url: 'https://claude.com/x' });
  const input = h.document.querySelector('.login-input');
  input.value = '  pasted-code  ';
  h.document.querySelector('.login-submit').dispatchEvent(new h.window.MouseEvent('click', { bubbles: true }));

  const sent = h.posted.find((m) => m.type === 'loginCode');
  assert.ok(sent, 'the host must be told');
  assert.equal(sent.code, 'pasted-code', 'trimmed — a pasted code often carries whitespace');
  assert.equal(sent.loginId, 'abc');
});

test('loginPrompt: Enter submits too', () => {
  const h = createHarness();
  h.send({ type: 'loginPrompt', loginId: 'abc', name: 'work', url: 'https://claude.com/x' });
  const input = h.document.querySelector('.login-input');
  input.value = 'typed-code';
  input.dispatchEvent(new h.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  assert.ok(h.posted.find((m) => m.type === 'loginCode'));
});

test('loginPrompt: an empty code is refused without bothering the daemon', () => {
  const h = createHarness();
  h.send({ type: 'loginPrompt', loginId: 'abc', name: 'work', url: 'https://claude.com/x' });
  h.document.querySelector('.login-submit').dispatchEvent(new h.window.MouseEvent('click', { bubbles: true }));
  assert.equal(h.posted.filter((m) => m.type === 'loginCode').length, 0);
  assert.match(h.document.querySelector('.login-status').textContent, /Enter the code/i);
});

test('loginResult: a failure re-enables the box so the code can be retyped', () => {
  const h = createHarness();
  h.send({ type: 'loginPrompt', loginId: 'abc', name: 'work', url: 'https://claude.com/x' });
  const input = h.document.querySelector('.login-input');
  input.value = 'wrong';
  h.document.querySelector('.login-submit').dispatchEvent(new h.window.MouseEvent('click', { bubbles: true }));
  h.send({ type: 'loginResult', ok: false, error: 'That code was not accepted' });

  assert.equal(input.disabled, false, 'a rejected code must not strand the user');
  assert.equal(input.value, '', 'and the stale code is cleared');
  assert.match(h.document.querySelector('.login-status').textContent, /not accepted/);
});

test('loginResult: success replaces the card with a confirmation', () => {
  const h = createHarness();
  h.send({ type: 'loginPrompt', loginId: 'abc', name: 'work', url: 'https://claude.com/x' });
  h.send({ type: 'loginResult', ok: true });
  assert.match(h.document.querySelector('.login-card').textContent, /Signed in/);
  assert.equal(h.document.querySelector('.login-input'), null);
});

test('loginPrompt: cancelling tells the host so the child process is stopped', () => {
  const h = createHarness();
  h.send({ type: 'loginPrompt', loginId: 'abc', name: 'work', url: 'https://claude.com/x' });
  h.document.querySelector('.login-cancel').dispatchEvent(new h.window.MouseEvent('click', { bubbles: true }));
  assert.ok(h.posted.find((m) => m.type === 'loginCancel' && m.loginId === 'abc'));
  assert.equal(h.document.querySelector('.login-card'), null);
});

// ---------- pinned "waiting for you" bar ------------------------------------

/**
 * A permission or question card sits in the transcript in chronological order,
 * but the conversation keeps scrolling while it waits — so the one thing
 * blocking progress scrolls out of sight and gets missed. The pin keeps it beside
 * the composer until it is answered.
 */
function pending(kind: 'permission' | 'question', requestId: string, seq: number) {
  return kind === 'permission'
    ? persisted({ type: 'permission_request', requestId, toolName: 'Bash', input: {} }, seq)
    : persisted(
        {
          type: 'question_request',
          requestId,
          questions: [{ question: 'Which branch?', header: 'Branch', options: [{ label: 'main' }, { label: 'dev' }] }],
        },
        seq,
      );
}

test('pinned: a permission request is pinned beside the composer', () => {
  const h = createHarness();
  h.send({ type: 'replay', reset: true, hasEarlier: false, info: {}, events: [pending('permission', 'r1', 0)] });

  const bar = h.document.querySelector('#pinned .pinned-bar');
  assert.ok(bar, 'the thing blocking progress must stay visible');
  assert.equal(h.document.getElementById('pinned').hasAttribute('hidden'), false);
  assert.match(bar.textContent, /Allow Bash/);
  // The card itself stays in the transcript, in order.
  assert.ok(h.document.querySelector('#thread .permission[data-request-id="r1"]'));
});

test('pinned: a question shows its text, not a generic label', () => {
  const h = createHarness();
  h.send({ type: 'replay', reset: true, hasEarlier: false, info: {}, events: [pending('question', 'q1', 0)] });
  assert.match(h.document.querySelector('#pinned .pinned-bar').textContent, /Which branch\?/);
});

test('pinned: answering clears it', () => {
  const h = createHarness();
  h.send({ type: 'replay', reset: true, hasEarlier: false, info: {}, events: [pending('permission', 'r1', 0)] });
  h.send(liveEvent({ type: 'permission_resolved', requestId: 'r1', allowed: true }, 0));

  assert.equal(h.document.querySelector('#pinned .pinned-bar'), null);
  assert.equal(h.document.getElementById('pinned').hasAttribute('hidden'), true);
});

/** Answering the oldest usually unblocks the rest; a stack would eat the panel. */
test('pinned: with several outstanding, shows the oldest and counts the rest', () => {
  const h = createHarness();
  h.send({
    type: 'replay',
    reset: true,
    hasEarlier: false,
    info: {},
    events: [pending('permission', 'r1', 0), pending('permission', 'r2', 1), pending('question', 'q1', 2)],
  });
  const bar = h.document.querySelector('#pinned .pinned-bar');
  assert.match(bar.textContent, /Allow Bash/, 'oldest first');
  assert.match(bar.textContent, /\+2 more/);

  // Answering the oldest promotes the next one rather than clearing the bar.
  h.send(liveEvent({ type: 'permission_resolved', requestId: 'r1', allowed: true }, 3));
  assert.match(h.document.querySelector('#pinned .pinned-bar').textContent, /\+1 more/);
});

test('pinned: nothing outstanding means no bar at all', () => {
  const h = createHarness();
  h.send({
    type: 'replay',
    reset: true,
    hasEarlier: false,
    info: {},
    events: [persisted({ type: 'user_message', text: 'hi' }, 0)],
  });
  assert.equal(h.document.getElementById('pinned').hasAttribute('hidden'), true);
});

/** A reset replay rebuilds the thread; a stale pin would point at a removed card. */
test('pinned: a reset replay clears stale pins', () => {
  const h = createHarness();
  h.send({ type: 'replay', reset: true, hasEarlier: false, info: {}, events: [pending('permission', 'r1', 0)] });
  assert.ok(h.document.querySelector('#pinned .pinned-bar'));

  h.send({
    type: 'replay',
    reset: true,
    hasEarlier: false,
    info: {},
    events: [persisted({ type: 'user_message', text: 'fresh' }, 0)],
  });
  assert.equal(h.document.querySelector('#pinned .pinned-bar'), null);
});

test('pinned: Show scrolls the card into view and highlights it', () => {
  const h = createHarness();
  h.send({ type: 'replay', reset: true, hasEarlier: false, info: {}, events: [pending('permission', 'r1', 0)] });
  const card = h.document.querySelector('#thread .permission[data-request-id="r1"]');
  h.document.querySelector('.pinned-show').dispatchEvent(new h.window.MouseEvent('click', { bubbles: true }));
  assert.ok(card.classList.contains('flash'), 'the jump should say which card it meant');
});

// ---------- subagent counter ------------------------------------------------

test('agents: the chip is hidden when nothing is fanned out', () => {
  const h = createHarness();
  h.send({ type: 'agents', agents: [] });
  assert.equal(h.document.getElementById('agents-chip').hasAttribute('hidden'), true);
});

test('agents: shows the count, and says the list is a click away', () => {
  const h = createHarness();
  h.send({
    type: 'agents',
    agents: [
      { id: 'a', description: 'Review PR 728' },
      { id: 'b', description: 'Run the migration audit' },
    ],
  });
  const chip = h.document.getElementById('agents-chip');
  assert.equal(chip.hasAttribute('hidden'), false);
  assert.equal(h.document.getElementById('agents-count').textContent, '2');
  assert.match(chip.getAttribute('title'), /2 subagents working/);
  assert.match(chip.getAttribute('title'), /click to list/i);
});

test('agents: one agent reads in the singular', () => {
  const h = createHarness();
  h.send({ type: 'agents', agents: [{ id: 'a', description: 'Solo' }] });
  assert.match(h.document.getElementById('agents-chip').getAttribute('title'), /1 subagent working/);
});

/** Agents finish; the chip has to disappear again rather than stick at the peak. */
test('agents: the chip clears when the last one goes quiet', () => {
  const h = createHarness();
  h.send({ type: 'agents', agents: [{ id: 'a', description: 'x' }, { id: 'b', description: 'y' }] });
  h.send({ type: 'agents', agents: [{ id: 'a', description: 'x' }] });
  assert.equal(h.document.getElementById('agents-count').textContent, '1');
  h.send({ type: 'agents', agents: [] });
  assert.equal(h.document.getElementById('agents-chip').hasAttribute('hidden'), true);
});

test('agents: clicking the chip lists what each one is doing', () => {
  const h = createHarness();
  h.send({
    type: 'agents',
    agents: [
      { id: 'a', description: 'Review PR 728' },
      { id: 'b', description: 'Run the migration audit' },
    ],
  });
  assert.equal(h.document.querySelector('.agents-menu:not([hidden])'), null, 'closed until asked');

  h.document.getElementById('agents-chip').dispatchEvent(new h.window.MouseEvent('click', { bubbles: true }));

  const menu = h.document.querySelector('.agents-menu');
  assert.equal(menu.hasAttribute('hidden'), false);
  const rows = [...menu.querySelectorAll('.agent-item')].map((r) => r.textContent);
  assert.deepEqual(rows, ['Review PR 728', 'Run the migration audit']);
  assert.match(menu.querySelector('.menu-title').textContent, /2 subagents working/);
});

test('agents: clicking again closes it', () => {
  const h = createHarness();
  h.send({ type: 'agents', agents: [{ id: 'a', description: 'x' }] });
  const chip = h.document.getElementById('agents-chip');
  chip.dispatchEvent(new h.window.MouseEvent('click', { bubbles: true }));
  chip.dispatchEvent(new h.window.MouseEvent('click', { bubbles: true }));
  assert.equal(h.document.querySelector('.agents-menu').hasAttribute('hidden'), true);
});

/** Agents come and go while you are reading the list. */
test('agents: an open list follows agents appearing and finishing', () => {
  const h = createHarness();
  h.send({ type: 'agents', agents: [{ id: 'a', description: 'first' }] });
  h.document.getElementById('agents-chip').dispatchEvent(new h.window.MouseEvent('click', { bubbles: true }));

  h.send({ type: 'agents', agents: [{ id: 'a', description: 'first' }, { id: 'b', description: 'second' }] });
  assert.equal(h.document.querySelectorAll('.agents-menu .agent-item').length, 2, 'updates in place');

  // The last one finishing takes the chip away, so the list must go with it.
  h.send({ type: 'agents', agents: [] });
  assert.equal(h.document.querySelector('.agents-menu').hasAttribute('hidden'), true);
  assert.equal(h.document.getElementById('agents-chip').hasAttribute('hidden'), true);
});

test('agents: a stoppable agent gets an ×, and clicking it asks the host to stop that one', () => {
  const h = createHarness();
  h.send({
    type: 'agents',
    agents: [{ id: 't1', taskId: 't1', description: 'Review PR 728', kind: 'agent' }],
  });
  h.document.getElementById('agents-chip').dispatchEvent(new h.window.MouseEvent('click', { bubbles: true }));

  const stop = h.document.querySelector('.agent-item .agent-stop');
  assert.ok(stop, 'a running agent should be stoppable');
  stop.dispatchEvent(new h.window.MouseEvent('click', { bubbles: true }));

  const sent = h.posted.find((m) => m.type === 'stopAgent');
  assert.equal(sent?.taskId, 't1');
  assert.equal(stop.disabled, true, 'no double-sending while it takes effect');
});

/**
 * An agent inferred from message activity has no task id, so there is nothing to
 * stop it with. A dead × would be worse than none.
 */
test('agents: an agent with no task id has no × at all', () => {
  const h = createHarness();
  h.send({ type: 'agents', agents: [{ id: 'a', description: 'inferred from activity' }] });
  h.document.getElementById('agents-chip').dispatchEvent(new h.window.MouseEvent('click', { bubbles: true }));

  assert.ok(h.document.querySelector('.agent-item'), 'it is still listed');
  assert.equal(h.document.querySelector('.agent-item .agent-stop'), null, 'but not stoppable');
});

test('agents: stopping marks the row until the CLI confirms by re-reporting', () => {
  const h = createHarness();
  h.send({ type: 'agents', agents: [{ id: 't1', taskId: 't1', description: 'x' }] });
  h.document.getElementById('agents-chip').dispatchEvent(new h.window.MouseEvent('click', { bubbles: true }));
  h.document.querySelector('.agent-stop').dispatchEvent(new h.window.MouseEvent('click', { bubbles: true }));
  assert.ok(h.document.querySelector('.agent-item').classList.contains('stopping'));

  // The CLI drops it from the live set; the row goes with it.
  h.send({ type: 'agents', agents: [] });
  assert.equal(h.document.querySelector('.agent-item'), null);
});

// ---------------------------------------------------------------------------
// Enter: sends from a desktop keyboard, makes a new line on a phone
//
// The composer sent on any unshifted Enter. On a phone that is the only key
// that can break a line — Shift lives behind a modifier layer — so writing two
// lines was impossible and a stray Return fired off a half-written message.
// ---------------------------------------------------------------------------

/** Types into the composer and presses Enter with the given modifiers. */
function pressEnter(h: Harness, text: string, init: Record<string, unknown> = {}): void {
  const input = h.document.getElementById('input') as unknown as { value: string; dispatchEvent(e: unknown): boolean };
  input.value = text;
  input.dispatchEvent(new h.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, ...init }));
}

const sentText = (h: Harness): unknown[] =>
  h.posted.filter((m) => m.type === 'send').map((m) => m.text);

test('composer: plain Enter sends on a desktop keyboard', () => {
  const h = createHarness('enter-desktop');
  pressEnter(h, 'ship it');
  assert.deepEqual(sentText(h), ['ship it']);
});

test('composer: Shift+Enter is a new line, not a send', () => {
  const h = createHarness('enter-shift');
  pressEnter(h, 'first line', { shiftKey: true });
  assert.deepEqual(sentText(h), [], 'the textarea keeps the keystroke');
});

test('composer: on a touch keyboard Enter makes a new line', () => {
  const h = createHarness('enter-phone', { coarsePointer: true });
  pressEnter(h, 'half a thought');
  assert.deepEqual(sentText(h), [], 'a phone Return must not fire the message');
});

/** The escape hatch on a phone with a hardware keyboard attached. */
test('composer: Cmd+Enter and Ctrl+Enter send on a touch keyboard', () => {
  const h = createHarness('enter-phone-modifier', { coarsePointer: true });
  pressEnter(h, 'with cmd', { metaKey: true });
  pressEnter(h, 'with ctrl', { ctrlKey: true });
  assert.deepEqual(sentText(h), ['with cmd', 'with ctrl']);
});

test('composer: Cmd+Enter also sends on a desktop keyboard', () => {
  const h = createHarness('enter-desktop-modifier');
  pressEnter(h, 'either way', { metaKey: true });
  assert.deepEqual(sentText(h), ['either way']);
});

/**
 * Selecting a candidate in an IME (Russian, Chinese, the phone's own
 * autocorrect) ends with Enter. That keystroke belongs to the keyboard, not to
 * the composer. Android reports it as keyCode 229 rather than isComposing.
 */
test('composer: Enter while an IME is composing neither sends nor is swallowed', () => {
  const h = createHarness('enter-ime');
  pressEnter(h, 'привет', { isComposing: true });
  pressEnter(h, 'привет', { keyCode: 229 });
  assert.deepEqual(sentText(h), []);
});

// ---------------------------------------------------------------------------
// The prompt bar: a section header for the exchange you are reading
//
// It used to track only the newest prompt — scroll up past it and the bar kept
// naming a question that was now far below, which is worse than showing
// nothing. And tapping it could only ever jump back to that same newest
// prompt.
// ---------------------------------------------------------------------------

/** Places the loaded prompts at the given viewport tops and scrolls. */
async function layout(h: Harness, tops: number[]): Promise<void> {
  const boxes = [...h.document.querySelectorAll('#thread > .user-msg')] as DomNode[];
  boxes.forEach((box: DomNode, i: number) => {
    box.dataset.top = String(tops[i]);
  });
  h.document.getElementById('messages').dispatchEvent(new h.window.MessageEvent('scroll', { data: null }));
  await h.flush();
}

function threeExchanges(h: Harness): void {
  h.send({
    type: 'replay',
    reset: true,
    hasEarlier: false,
    events: [
      persisted({ type: 'user_message', text: 'add the rate limit bar' }),
      persisted({ type: 'assistant_text', text: 'done' }),
      persisted({ type: 'user_message', text: 'now rotate accounts' }),
      persisted({ type: 'assistant_text', text: 'done' }),
      persisted({ type: 'user_message', text: 'enter should make a new line' }),
    ],
    info: {},
  });
}

const barText = (h: Harness): string => h.document.getElementById('prompt-bar').textContent;
const barHidden = (h: Harness): boolean => h.document.getElementById('prompt-bar').hidden;

test('prompt bar: scrolling up past a prompt falls back to the one before it', async () => {
  const h = createHarness('prompt-bar-scroll');
  threeExchanges(h);

  // Reading the newest exchange: every prompt is above the viewport.
  await layout(h, [-900, -400, -80]);
  assert.equal(barText(h), 'enter should make a new line');

  // Scrolled up so the newest prompt is on screen — the content at the top of
  // the viewport still belongs to the exchange before it.
  await layout(h, [-500, -120, 300]);
  assert.equal(barText(h), 'now rotate accounts');

  await layout(h, [-200, 150, 600]);
  assert.equal(barText(h), 'add the rate limit bar');
});

test('prompt bar: nothing above the first loaded prompt means no bar', async () => {
  const h = createHarness('prompt-bar-top');
  threeExchanges(h);
  await layout(h, [40, 300, 700]);
  assert.equal(barHidden(h), true);
});

test('prompt bar: tapping it lists every prompt in the loaded history, newest first', async () => {
  const h = createHarness('prompt-menu-list');
  threeExchanges(h);
  await layout(h, [-900, -400, -80]);

  h.document.getElementById('prompt-bar').dispatchEvent(new h.window.MouseEvent('click', { bubbles: true }));
  const items = [...h.document.querySelectorAll('.prompt-item .prompt-label')] as DomNode[];
  assert.deepEqual(
    items.map((i: DomNode) => i.textContent),
    ['enter should make a new line', 'now rotate accounts', 'add the rate limit bar'],
  );
});

test('prompt bar: the list marks the exchange you are in', async () => {
  const h = createHarness('prompt-menu-check');
  threeExchanges(h);
  await layout(h, [-500, -120, 300]); // reading the middle exchange

  h.document.getElementById('prompt-bar').dispatchEvent(new h.window.MouseEvent('click', { bubbles: true }));
  const checked = [...h.document.querySelectorAll('.prompt-item')]
    .filter((item: DomNode) => item.querySelector('.menu-check').textContent === '✓')
    .map((item: DomNode) => item.querySelector('.prompt-label').textContent);
  assert.deepEqual(checked, ['now rotate accounts']);
});

test('prompt bar: picking a message jumps to it and closes the list', async () => {
  const h = createHarness('prompt-menu-jump');
  threeExchanges(h);
  await layout(h, [-900, -400, -80]);

  h.document.getElementById('prompt-bar').dispatchEvent(new h.window.MouseEvent('click', { bubbles: true }));
  const oldest = h.document.querySelectorAll('.prompt-item')[2];
  oldest.dispatchEvent(new h.window.MouseEvent('click', { bubbles: true }));

  const target = h.document.querySelectorAll('#thread > .user-msg')[0];
  assert.equal(h.scrollIntoViewCalls.at(-1), target, 'jumped to the message that was picked');
  assert.equal(h.document.querySelector('.prompt-menu').hidden, true);
});

test('prompt bar: tapping again closes the list', async () => {
  const h = createHarness('prompt-menu-toggle');
  threeExchanges(h);
  await layout(h, [-900, -400, -80]);
  const bar = h.document.getElementById('prompt-bar');

  bar.dispatchEvent(new h.window.MouseEvent('click', { bubbles: true }));
  assert.equal(h.document.querySelector('.prompt-menu').hidden, false);
  bar.dispatchEvent(new h.window.MouseEvent('click', { bubbles: true }));
  assert.equal(h.document.querySelector('.prompt-menu').hidden, true);
});

/** A switch to another session must not leave the old chat's prompts listed. */
test('prompt bar: a reset replay clears the list', async () => {
  const h = createHarness('prompt-menu-reset');
  threeExchanges(h);
  await layout(h, [-900, -400, -80]);

  h.send({
    type: 'replay',
    reset: true,
    hasEarlier: false,
    events: [persisted({ type: 'user_message', text: 'a different session' })],
    info: {},
  });
  await layout(h, [-100]);

  h.document.getElementById('prompt-bar').dispatchEvent(new h.window.MouseEvent('click', { bubbles: true }));
  const items = [...h.document.querySelectorAll('.prompt-item .prompt-label')] as DomNode[];
  assert.deepEqual(items.map((i: DomNode) => i.textContent), ['a different session']);
});

// ---------------------------------------------------------------------------
// Subagent badges
//
// Several subagents write into this one transcript at once and their messages
// arrive interleaved. Unbadged, the chat reads as one confused voice.
// ---------------------------------------------------------------------------

const badges = (h: Harness): string[] =>
  [...h.document.querySelectorAll('.agent-badge')].map((b: DomNode) => b.textContent);

test('agent badge: a subagent message is named', () => {
  const h = createHarness('agent-badge');
  h.send(liveEvent({ type: 'assistant_text', text: 'the socket was stale', agent: 'Check daemon logs' }));
  assert.deepEqual(badges(h), ['Check daemon logs']);
  assert.equal(h.document.querySelector('.assistant.from-agent') !== null, true);
});

test('agent badge: the main thread is left unmarked', () => {
  const h = createHarness('agent-badge-main');
  h.send(liveEvent({ type: 'assistant_text', text: 'answering directly' }));
  assert.deepEqual(badges(h), []);
  assert.equal(h.document.querySelector('.from-agent'), null);
});

/** The colour is the whole point: two agents interleaved, told apart at a glance. */
test('agent badge: each agent keeps one colour, and two agents differ', () => {
  const h = createHarness('agent-badge-tint');
  h.send(liveEvent({ type: 'assistant_text', text: 'a1', agent: 'Audit rotation' }));
  h.send(liveEvent({ type: 'assistant_text', text: 'b1', agent: 'Check daemon logs' }));
  h.send(liveEvent({ type: 'assistant_text', text: 'a2', agent: 'Audit rotation' }));

  const tints = [...h.document.querySelectorAll('.assistant.from-agent')].map(
    (b: DomNode) => b.dataset.tint,
  );
  assert.equal(tints[0], tints[2], 'the same agent must not change colour mid-conversation');
  assert.notEqual(tints[0], tints[1], 'two agents writing at once must not share one');
  assert.ok(tints.every((t: string) => Number(t) >= 0 && Number(t) < 8), `tint out of range: ${tints}`);
});

test("agent badge: a subagent's tool card is badged too", () => {
  const h = createHarness('agent-badge-tool');
  h.send(liveEvent({ type: 'tool_use', toolUseId: 't1', toolName: 'Read', input: {}, agent: 'Audit rotation' }));
  const card = h.document.querySelector('.tool-card.from-agent');
  assert.notEqual(card, null, 'the card carries the rail');
  assert.equal(card.querySelector('.agent-badge').textContent, 'Audit rotation');
  assert.equal(
    card.querySelector('.agent-badge').nextSibling.textContent,
    'Read',
    'the badge reads before the tool name, not after it',
  );
});

test('agent badge: an empty agent name is treated as the main thread', () => {
  const h = createHarness('agent-badge-empty');
  h.send(liveEvent({ type: 'assistant_text', text: 'no name', agent: '' }));
  assert.deepEqual(badges(h), []);
});

// ---------------------------------------------------------------------------
// Empty state
//
// A fresh panel was a bare grey rectangle above the composer — no greeting, no
// state, and for someone who has never signed in, no hint that their first
// message was about to fail for a reason they could not guess.
// ---------------------------------------------------------------------------

test('empty state: a session with no history says what this is', () => {
  const h = createHarness('empty-fresh');
  h.send({ type: 'replay', reset: true, hasEarlier: false, events: [], info: {} });
  const box = h.document.querySelector('.empty-state');
  assert.notEqual(box, null, 'a fresh session must not render a blank rectangle');
  assert.match(box.textContent, /daemon/, 'and should say why this session is different');
});

test('empty state: it offers the way to sign in', () => {
  const h = createHarness('empty-signin');
  h.send({ type: 'replay', reset: true, hasEarlier: false, events: [], info: {} });
  h.document.querySelector('.empty-action').dispatchEvent(new h.window.MouseEvent('click', { bubbles: true }));
  assert.ok(
    h.posted.some((m) => m.type === 'addAccount'),
    'the button must reach the host, not just look clickable',
  );
});

test('empty state: any real content replaces it', () => {
  const h = createHarness('empty-then-content');
  h.send({ type: 'replay', reset: true, hasEarlier: false, events: [], info: {} });
  h.send(liveEvent({ type: 'user_message', text: 'hello' }));
  assert.equal(h.document.querySelector('.empty-state'), null);
});

test('empty state: a replay with events never shows it', () => {
  const h = createHarness('empty-with-events');
  h.send({
    type: 'replay',
    reset: true,
    hasEarlier: false,
    events: [persisted({ type: 'user_message', text: 'hi' })],
    info: {},
  });
  assert.equal(h.document.querySelector('.empty-state'), null);
});

/** Scrolled-away history is not an empty session. */
test('empty state: a window with earlier history never shows it', () => {
  const h = createHarness('empty-has-earlier');
  h.send({ type: 'replay', reset: true, hasEarlier: true, events: [], info: {} });
  assert.equal(h.document.querySelector('.empty-state'), null);
});

// ---------- an account whose login has died ---------------------------------

/** Rotation knows this account is dead; the menu is where you find out. */
function withExpiredAccount(h: Harness): void {
  h.send({
    type: 'accounts',
    accounts: [
      { name: 'default', configDir: null, active: true, signedIn: true, loginExpired: false },
      { name: 'work', configDir: '/acc/work', active: false, signedIn: true, loginExpired: true },
    ],
  });
  h.document.getElementById('model-pill').dispatchEvent(
    new h.window.MouseEvent('click', { bubbles: true }),
  );
}

function menuItemFor(h: Harness, name: string): DomNode {
  const items = [...h.document.querySelectorAll('.menu-item')] as DomNode[];
  const found = items.find((i) => i.textContent.includes(name));
  assert.ok(found, `no menu row for ${name}`);
  return found;
}

/**
 * An expired token is still on disk, so the row looked as healthy as any other
 * and switching to it was silent. The first sign was the next turn failing.
 */
test('account menu: an account whose login has expired says so', () => {
  const h = createHarness('account-expired');
  withExpiredAccount(h);
  assert.match(menuItemFor(h, 'work').textContent, /work — login expired/);
  assert.ok(
    menuItemFor(h, 'work').classList.contains('account-unauthed'),
    'it should read as unusable, like one with no credentials at all',
  );
  assert.doesNotMatch(menuItemFor(h, 'default').textContent, /expired/, 'and the live one must not');
});

test('account menu: choosing it still switches, because that is what was asked', () => {
  const h = createHarness('account-expired-switch');
  withExpiredAccount(h);
  menuItemFor(h, 'work').dispatchEvent(new h.window.MouseEvent('click', { bubbles: true }));
  const asked = h.posted.filter((m) => m.type === 'setAccount');
  assert.equal(asked.length, 1);
  assert.equal(asked[0].configDir, '/acc/work', 'refusing the choice would be worse than warning');
});

test('account menu: choosing it offers the sign-in that fixes it', () => {
  const h = createHarness('account-expired-offer');
  withExpiredAccount(h);
  menuItemFor(h, 'work').dispatchEvent(new h.window.MouseEvent('click', { bubbles: true }));
  const notice = h.document.querySelector('#thread .relogin') as DomNode;
  assert.ok(notice, 'the switch went through in silence');
  assert.match(notice.textContent, /login for "work" has expired/);
  const button = notice.querySelector('.notice-action') as DomNode;
  assert.match(button.textContent, /Sign in to "work"/);
  button.dispatchEvent(new h.window.MouseEvent('click', { bubbles: true }));
  const login = h.posted.filter((m) => m.type === 'addAccount');
  assert.equal(login.length, 1, 'the button must start the login, not just look like it would');
  assert.equal(login[0].account, 'work', 'and for the account that failed, not a fresh one');
});

test('account menu: a healthy account is switched to without a word', () => {
  const h = createHarness('account-healthy');
  withExpiredAccount(h);
  menuItemFor(h, 'default').dispatchEvent(new h.window.MouseEvent('click', { bubbles: true }));
  assert.equal(h.document.querySelector('#thread .relogin'), null, 'nothing to warn about');
});

/**
 * The default account is listed whether or not it has credentials. On a machine
 * that has never run Claude Code it was therefore shown ticked and active while
 * every message failed, with nothing anywhere saying why.
 */
test('account menu: an account with no credentials says so', () => {
  const h = createHarness('account-unauthed');
  h.send({
    type: 'accounts',
    accounts: [
      { name: 'default', configDir: null, active: true, signedIn: false },
      { name: 'work', configDir: '/acc/work', active: false, signedIn: true },
    ],
  });
  h.document.getElementById('model-pill').dispatchEvent(new h.window.MouseEvent('click', { bubbles: true }));

  const labels = [...h.document.querySelectorAll('.menu-item')].map((i: DomNode) => i.textContent);
  assert.ok(
    labels.some((l: string) => /default — not signed in/.test(l)),
    `the unusable account is not marked: ${labels.join(' | ')}`,
  );
  assert.ok(
    labels.some((l: string) => /(^|\s)work$/.test(l.trim())),
    'a usable account must not be marked',
  );
  assert.equal(h.document.querySelectorAll('.account-unauthed').length, 1);
});

// ---------- each chat has its own account -----------------------------------

/**
 * The server runs each chat on its own account. The menu used to tick the
 * server-wide default and switch every chat, so a chat moved to another account
 * (by the phone, or by a limit) still showed the default ticked.
 */
function withChatOn(h: Harness, accountDir: string | null, account: string): void {
  h.send({
    type: 'accounts',
    accounts: [
      { name: 'default', configDir: null, active: true, signedIn: true },
      { name: 'work', configDir: '/acc/work', active: false, signedIn: true },
      { name: 'spare', configDir: '/acc/spare', active: false, signedIn: true },
    ],
  });
  h.send({ type: 'replay', reset: true, hasEarlier: false, events: [], info: { account, accountDir } });
  h.document.getElementById('model-pill').dispatchEvent(new h.window.MouseEvent('click', { bubbles: true }));
}

/** The ticked rows of the account section only: model and effort have a "default" row too. */
function ticked(h: Harness): string[] {
  const all = [...h.document.querySelector('.model-menu').children] as DomNode[];
  const start = all.findIndex((n) => n.classList.contains('menu-title') && /^Account/.test(n.textContent));
  return all.slice(start + 1)
    .filter((i) => i.querySelector('.menu-check')?.textContent === '✓')
    .map((i) => i.textContent.replace('✓', '').trim());
}

test('account menu: ticks the account this chat runs on, not the default', () => {
  const h = createHarness('chat-account-tick');
  withChatOn(h, '/acc/work', 'work');
  const titles = [...h.document.querySelectorAll('.menu-title')].map((t: DomNode) => t.textContent);
  assert.ok(titles.includes('Account for this chat'), `titles: ${titles.join(' | ')}`);
  assert.deepEqual(ticked(h), ['work']);
});

test('account menu: the default account is ticked when the chat is on it', () => {
  const h = createHarness('chat-account-default');
  withChatOn(h, null, 'default');
  assert.ok(ticked(h).includes('default'));
  assert.ok(!ticked(h).includes('work'));
});

test('account menu: choosing an account moves only this chat', () => {
  const h = createHarness('chat-account-move');
  withChatOn(h, '/acc/work', 'work');
  menuItemFor(h, 'spare').dispatchEvent(new h.window.MouseEvent('click', { bubbles: true }));
  const moved = h.posted.filter((m) => m.type === 'setSessionAccount');
  assert.equal(moved.length, 1);
  assert.equal(moved[0].configDir, '/acc/spare');
  assert.equal(h.posted.filter((m) => m.type === 'setAccount').length, 0, 'every other chat must stay put');
});

test('account menu: every chat can still be put on this chat\'s account', () => {
  const h = createHarness('chat-account-every');
  withChatOn(h, '/acc/work', 'work');
  menuItemFor(h, 'Every chat on work').dispatchEvent(new h.window.MouseEvent('click', { bubbles: true }));
  const all = h.posted.filter((m) => m.type === 'setAccount');
  assert.equal(all.length, 1);
  assert.equal(all[0].configDir, '/acc/work');
});

test('account menu: follows the chat when it is moved elsewhere', () => {
  const h = createHarness('chat-account-follow');
  withChatOn(h, '/acc/work', 'work');
  h.send({ type: 'chatAccount', account: 'spare', accountDir: '/acc/spare' });
  h.document.getElementById('model-pill').dispatchEvent(new h.window.MouseEvent('click', { bubbles: true }));
  if (!h.document.querySelector('.menu-title')) {
    h.document.getElementById('model-pill').dispatchEvent(new h.window.MouseEvent('click', { bubbles: true }));
  }
  assert.ok(ticked(h).includes('spare'), `ticked: ${ticked(h).join(' | ')}`);
  assert.ok(!ticked(h).includes('work'));
});

test('account menu: a server that does not say the chat\'s account keeps the old switch', () => {
  const h = createHarness('chat-account-old-server');
  withExpiredAccount(h);
  const titles = [...h.document.querySelectorAll('.menu-title')].map((t: DomNode) => t.textContent);
  assert.ok(titles.includes('Account'));
  assert.ok(ticked(h).includes('default'));
});

// ---------------------------------------------------------------------------
// Soft keyboard fit
//
// This document is an iframe inside the editor. visualViewport describes the
// visible band in *this frame's* coordinates: offsetTop is where the band
// starts relative to our layout viewport -- negative when it starts above us,
// which is the ordinary case for a frame below browser chrome -- and height is
// how tall it is. The last row anyone can see is offsetTop + height, and that
// is where the document should end.
// ---------------------------------------------------------------------------

/**
 * A phone.
 *
 * `chromeAbove` is whatever sits between the top of the window and the top of
 * this frame: browser toolbar, tab bar, editor tabs. The browser reports it as
 * a negative offsetTop, so nothing here has to measure or remember it.
 * `bandHeight` is how tall the visible band is -- what a keyboard shrinks.
 */
function withViewport(
  h: Harness,
  opts: { chromeAbove: number; bandHeight: number; frame: number },
): void {
  const vv = h.window.visualViewport as DomNode;
  vv.height = opts.bandHeight;
  vv.offsetTop = -opts.chromeAbove;
  Object.defineProperty(h.window, 'innerHeight', { value: opts.frame, configurable: true });
  vv.dispatchEvent(new h.window.MessageEvent('resize', { data: null }));
}

const bodyHeight = (h: Harness): number => parseInt(h.document.body.style.height, 10);
const bodyTop = (h: Harness): number => parseInt(h.document.body.style.paddingTop || '0', 10);

test('keyboard: with no keyboard the body fills the frame', () => {
  const h = createHarness('kbd-rest');
  withViewport(h, { chromeAbove: 200, bandHeight: 2400, frame: 2200 });
  assert.equal(bodyHeight(h), 2200, 'never taller than the frame it lives in');
});

/**
 * The bug this was written for: a band 1300 tall starting 200px above this
 * frame leaves 1100px of it showing. Sizing the body to 1300 hid the last
 * 200px -- the row with the send button.
 */
test('keyboard: the body ends where the visible band ends', () => {
  const h = createHarness('kbd-up');
  withViewport(h, { chromeAbove: 200, bandHeight: 2400, frame: 2200 });
  withViewport(h, { chromeAbove: 200, bandHeight: 1300, frame: 2200 }); // keyboard opens
  assert.equal(bodyHeight(h), 1100, 'was 1300, hiding the composer row');
});

test('keyboard: closing it restores the full frame', () => {
  const h = createHarness('kbd-close');
  withViewport(h, { chromeAbove: 200, bandHeight: 2400, frame: 2200 });
  withViewport(h, { chromeAbove: 200, bandHeight: 1300, frame: 2200 });
  withViewport(h, { chromeAbove: 200, bandHeight: 2400, frame: 2200 });
  assert.equal(bodyHeight(h), 2200);
});

/**
 * A wrong measurement must not collapse the panel to nothing.
 *
 * A band of 250 starting 200 above leaves 50px, which is small and *positive*:
 * a negative height is rejected by CSS and the previous one silently stays, so
 * a test using one passes whether the floor exists or not.
 */
test('keyboard: never collapses below a usable height', () => {
  const h = createHarness('kbd-floor');
  withViewport(h, { chromeAbove: 200, bandHeight: 2400, frame: 2200 });
  withViewport(h, { chromeAbove: 200, bandHeight: 250, frame: 2200 });
  assert.ok(bodyHeight(h) >= 200, `collapsed to ${bodyHeight(h)}`);
});

/**
 * Rotation changes every number at once. The old version measured the chrome
 * while nothing covered the frame and subtracted that remembered figure, so it
 * needed a moment at rest to notice; the band is simply read each time.
 */
test('keyboard: rotation needs no remeasuring', () => {
  const h = createHarness('kbd-rotate');
  withViewport(h, { chromeAbove: 200, bandHeight: 2400, frame: 2200 }); // portrait
  // Landscape, with a keyboard already up and different chrome -- never seen at
  // rest, which is exactly what the remembered measurement got wrong.
  withViewport(h, { chromeAbove: 100, bandHeight: 600, frame: 1000 });
  assert.equal(bodyHeight(h), 500);
});

/**
 * The band has two edges and a keyboard is only ever one of them. When
 * something covers the *top* of the frame -- a browser bar overlapping it, a
 * pinch-zoomed page panned down -- offsetTop is positive, and the rows above it
 * cannot be seen. The title bar is row zero, so fixing only the bottom edge
 * left it hidden under whatever was covering it.
 */
test('keyboard: content starts where the band starts, not where the frame does', () => {
  const h = createHarness('kbd-top');
  // The band begins 180px into the frame and ends 400px before it does.
  withViewport(h, { chromeAbove: -180, bandHeight: 1620, frame: 2200 });
  assert.equal(bodyTop(h), 180, 'the title bar was under the top bar');
  assert.equal(bodyHeight(h), 1800, 'and the composer stops where the band does');
});

test('keyboard: nothing covering the top means no padding at all', () => {
  const h = createHarness('kbd-top-none');
  withViewport(h, { chromeAbove: 200, bandHeight: 2400, frame: 2200 });
  assert.equal(bodyTop(h), 0);
});

/**
 * Chrome on Android now puts its address bar at the *bottom* by default, below
 * the page and above the keyboard. Nothing sits above the frame, and the band
 * is short because the bar and the keyboard both eat into it -- so a version
 * that works out "the chrome above" and subtracts it corrects in the wrong
 * direction. offsetTop reports the layout as it actually is.
 */
test('keyboard: an address bar below the page is not chrome above it', () => {
  const h = createHarness('kbd-bottom-bar');
  withViewport(h, { chromeAbove: 0, bandHeight: 2250, frame: 2400 }); // 150px bar at rest
  assert.equal(bodyHeight(h), 2250, 'the bar already takes its share');
  withViewport(h, { chromeAbove: 0, bandHeight: 1250, frame: 2400 }); // keyboard too
  assert.equal(bodyHeight(h), 1250);
});

/**
 * "Log in to another account…" is wrong when you have none, which is exactly
 * when someone is hunting for this item: a new user reads it, concludes it is
 * not what they want, and goes looking for a sign-in that does not exist.
 */
test('account menu: the sign-in item does not say "another" when there are none', () => {
  const h = createHarness('signin-wording-none');
  h.send({
    type: 'accounts',
    accounts: [{ name: 'default', configDir: null, active: true, signedIn: false }],
  });
  h.document.getElementById('model-pill').dispatchEvent(new h.window.MouseEvent('click', { bubbles: true }));
  const labels = [...h.document.querySelectorAll('.menu-item')].map((i: DomNode) => i.textContent);
  assert.ok(labels.some((l: string) => /Sign in to Claude/.test(l)), labels.join(' | '));
  assert.ok(!labels.some((l: string) => /another account/.test(l)));
});

test('account menu: it does say "another" once one account works', () => {
  const h = createHarness('signin-wording-some');
  h.send({
    type: 'accounts',
    accounts: [{ name: 'work', configDir: '/acc/work', active: true, signedIn: true }],
  });
  h.document.getElementById('model-pill').dispatchEvent(new h.window.MouseEvent('click', { bubbles: true }));
  const labels = [...h.document.querySelectorAll('.menu-item')].map((i: DomNode) => i.textContent);
  assert.ok(labels.some((l: string) => /another account/.test(l)), labels.join(' | '));
});

/**
 * A host carrying `interactive-widget=resizes-content` shrinks the LAYOUT
 * viewport rather than the visual one, so this frame simply gets a smaller
 * innerHeight. Taking the smaller of the two means the panel follows either,
 * without needing to know which the platform did.
 *
 * Where a host does neither, nothing here can see the keyboard, and the
 * guesses that stood in for it reserved space on screens with no keyboard on
 * them. That is the server's job now, not this file's.
 */
test('keyboard: a shrinking frame is followed, not just a shrinking viewport', () => {
  const h = createHarness('kbd-layout-shrink');
  withViewport(h, { chromeAbove: 200, bandHeight: 2400, frame: 2200 });
  assert.equal(bodyHeight(h), 2200);

  // The keyboard resized the workbench: the frame shrank, the window did not.
  withViewport(h, { chromeAbove: 200, bandHeight: 2400, frame: 1300 });
  assert.equal(bodyHeight(h), 1300);
});

// ---------------------------------------------------------------------------
// The branch chip lists where the conversation is working
//
// The chip can only ever name one place, and once subagents take worktrees of
// their own it names none of them -- it counts. The names lived in a tooltip,
// which does not exist on a touch screen.
// ---------------------------------------------------------------------------

function sendPlaces(h: Harness, name: string, worktree: boolean, places: unknown[]): void {
  h.send({ type: 'branch', name, worktree, path: '/repo', held: [], places });
}

const openChip = (h: Harness): void =>
  h.document.getElementById('branch-chip').dispatchEvent(new h.window.MouseEvent('click', { bubbles: true }));

test('branch chip: one place shows its name and lists just that', () => {
  const h = createHarness('branch-one');
  sendPlaces(h, 'main', false, [
    { name: 'main', branch: 'main', path: '/repo', worktree: false, current: true },
  ]);
  assert.match(h.document.getElementById('branch-chip').textContent, /main/);

  openChip(h);
  const names = [...h.document.querySelectorAll('.place-name')].map((n: DomNode) => n.textContent);
  assert.deepEqual(names, ['main']);
});

test('branch chip: several places are all listed, with the current one marked', () => {
  const h = createHarness('branch-many');
  sendPlaces(h, '3', true, [
    { name: 'main', branch: 'main', path: '/repo', worktree: false, current: true },
    { name: '1130', branch: 'fix/1130', path: '/repo/.claude/worktrees/1130', worktree: true, current: false },
    { name: '1131', branch: 'fix/1131', path: '/repo/.claude/worktrees/1131', worktree: true, current: false },
  ]);
  // The chip counts rather than naming one of three.
  assert.match(h.document.getElementById('branch-chip').textContent, /3/);

  openChip(h);
  const names = [...h.document.querySelectorAll('.place-name')].map((n: DomNode) => n.textContent);
  assert.deepEqual(names, ['main', '1130', '1131']);

  const checked = [...h.document.querySelectorAll('.place-item')]
    .filter((row: DomNode) => row.querySelector('.menu-check').textContent === '✓')
    .map((row: DomNode) => row.querySelector('.place-name').textContent);
  assert.deepEqual(checked, ['main'], 'the session should mark where it is itself');
});

/** A worktree is named for the task it was cut for, not the branch it is on. */
test('branch chip: a worktree shows its branch beside its name', () => {
  const h = createHarness('branch-branchname');
  sendPlaces(h, '2', true, [
    { name: 'main', branch: 'main', path: '/repo', worktree: false, current: true },
    { name: '1130', branch: 'fix/1130', path: '/w/1130', worktree: true, current: false },
  ]);
  openChip(h);
  const branches = [...h.document.querySelectorAll('.place-branch')].map((n: DomNode) => n.textContent);
  assert.deepEqual(branches, ['fix/1130'], 'a branch equal to the name would be noise');
});

test('branch chip: tapping again closes the list', () => {
  const h = createHarness('branch-toggle');
  sendPlaces(h, 'main', false, [
    { name: 'main', branch: 'main', path: '/repo', worktree: false, current: true },
  ]);
  openChip(h);
  assert.equal(h.document.querySelector('.branch-menu').hidden, false);
  openChip(h);
  assert.equal(h.document.querySelector('.branch-menu').hidden, true);
});

// ---------------------------------------------------------------------------
// An expired login is one click from fixed
//
// Rotation moved to an account whose OAuth had lapsed. The turn died and the
// notice said to run a command from the Command Palette -- homework, for a
// problem the panel already knew the answer to: it knows which account stopped
// working.
// ---------------------------------------------------------------------------

test('an auth error offers to sign in to the account that failed', () => {
  const h = createHarness('signin-button');
  h.send(liveEvent({
    type: 'status',
    status: 'error',
    detail: 'Not signed in to Claude.',
    action: 'signin',
    account: 'serokell',
  }));
  const button = h.document.querySelector('.notice-action');
  assert.notEqual(button, null, 'the notice is advice with no way to act on it');
  assert.match(button.textContent, /serokell/, 'name the account, since there are several');

  button.dispatchEvent(new h.window.MouseEvent('click', { bubbles: true }));
  const sent = h.posted.find((m) => m.type === 'addAccount');
  assert.ok(sent, 'the button did nothing');
  assert.equal(sent.account, 'serokell', 'renewing the wrong account fixes nothing');
});

test('an auth error with no account still offers to sign in', () => {
  const h = createHarness('signin-button-noaccount');
  h.send(liveEvent({ type: 'status', status: 'error', detail: 'Not signed in.', action: 'signin' }));
  const button = h.document.querySelector('.notice-action');
  assert.match(button.textContent, /Sign in to Claude/);
  button.dispatchEvent(new h.window.MouseEvent('click', { bubbles: true }));
  assert.equal(h.posted.find((m) => m.type === 'addAccount')?.account, null);
});

/** Every other error is still just a message; a button would be noise. */
test('an ordinary error gets no button', () => {
  const h = createHarness('signin-none');
  h.send(liveEvent({ type: 'status', status: 'error', detail: 'Context low' }));
  assert.equal(h.document.querySelector('.notice-action'), null);
});

// ---------- pinch zoom, and where a preview goes ----------------------------

/** A touch event jsdom will not build: only `touches` is ever read. */
function touch(h: Harness, target: DomNode, type: string, points: [number, number][]): void {
  const ev = new h.window.Event(type, { bubbles: true, cancelable: true });
  ev.touches = points.map(([clientX, clientY]) => ({ clientX, clientY }));
  target.dispatchEvent(ev);
}

function transformOf(node: DomNode): { x: number; y: number; scale: number } {
  const m = /translate\(([-\d.]+)px, ([-\d.]+)px\) scale\(([-\d.]+)\)/.exec(node.style.transform);
  assert.ok(m, `unreadable transform: ${node.style.transform}`);
  return { x: Number(m[1]), y: Number(m[2]), scale: Number(m[3]) };
}

/**
 * A pinch has to hold the picture still under the fingers. The box is scaled
 * about its own centre (no transform-origin is set), and the maths ignored
 * that centre -- so it zoomed about a point half a picture away and whatever
 * you aimed at slid out from under you.
 */
test('pinch: the point between the fingers stays between the fingers', () => {
  const h = createHarness('pinch-centre');
  h.send({
    type: 'replay',
    reset: true,
    hasEarlier: false,
    info: {},
    imageUris: { [SHOT]: SHOT_URI },
    events: [
      persisted({
        type: 'user_message',
        text: 'x',
        attachments: [{ kind: 'image', label: 'shot.png', path: SHOT, mediaType: 'image/png' }],
      }),
    ],
  });
  h.document.querySelector('#thread .img-thumb').dispatchEvent(
    new h.window.MouseEvent('click', { bubbles: true }),
  );
  const img = h.document.querySelector('.lightbox img') as DomNode;
  // A 400x400 box at the origin: its centre, which it scales about, is (200,200).
  Object.assign(img.dataset, { left: '0', width: '400', top: '0', height: '400' });

  // Pinch open to 2x around a midpoint up and to the left of that centre.
  const mid: [number, number] = [100, 100];
  touch(h, img, 'touchstart', [[50, 100], [150, 100]]);
  touch(h, img, 'touchmove', [[0, 100], [200, 100]]);

  const t = transformOf(img);
  assert.equal(t.scale, 2);
  // Where the box point that started under the fingers has ended up:
  // screen = centre + translate + scale * ((finger - centre - translate0) / 1).
  const CENTRE = 200;
  const held = CENTRE + t.x + t.scale * (mid[0] - CENTRE);
  assert.ok(
    Math.abs(held - mid[0]) < 0.5,
    `the point aimed at moved from ${mid[0]} to ${held}`,
  );
});

/**
 * An inline frame is up to 320x220. Dropped into a sentence it drags the line
 * box down to its own height and strands the words beside it, halfway down a
 * paragraph. It belongs under the block instead.
 */
test('preview: a path inside a sentence is lifted out of the prose', () => {
  const h = createHarness('preview-in-prose');
  h.send({
    type: 'replay',
    reset: true,
    hasEarlier: false,
    info: {},
    imageUris: { [SHOT]: SHOT_URI },
    events: [persisted({ type: 'user_message', text: `once you reload ${SHOT} shows a badge` })],
  });
  const img = h.document.querySelector('#thread .img-thumb img') as DomNode;
  assert.ok(img, 'the picture should still be shown');
  assert.equal(
    img.parentNode.parentNode.className,
    'preview-row',
    'a preview wedged into the sentence leaves the words stranded beside it',
  );
  const text = h.document.querySelector('#thread .user-msg').textContent;
  assert.match(text, /once you reload/);
  assert.match(text, /shows a badge/);
  assert.ok(
    h.document.querySelector('#thread a.file-link'),
    'the sentence should keep something in place of the path',
  );
});

test('preview: a path on a line of its own still becomes the picture', () => {
  const h = createHarness('preview-alone');
  h.send({
    type: 'replay',
    reset: true,
    hasEarlier: false,
    info: {},
    imageUris: { [SHOT]: SHOT_URI },
    events: [persisted({ type: 'user_message', text: SHOT })],
  });
  const img = h.document.querySelector('#thread .img-thumb img') as DomNode;
  assert.ok(img, 'showing the picture is the whole message');
  assert.notEqual(
    img.parentNode.parentNode.className,
    'preview-row',
    'nothing to lift it out of: it should stand where the path stood',
  );
});

// ---------- taking a file away ----------------------------------------------

const ZIP = '/home/coder/code-workspace/blooper-legal-drafts-2026-09-04.zip';

function withZip(h: Harness, text = `Zip is at ${ZIP}`): void {
  h.send({
    type: 'replay',
    reset: true,
    hasEarlier: false,
    info: {},
    downloads: { [ZIP]: { name: 'blooper-legal-drafts-2026-09-04.zip', size: 2_517_000 } },
    events: [persisted({ type: 'user_message', text })],
  });
}

/**
 * A path to an archive used to be plain text, and the file links that did exist
 * opened an editor -- which for a zip is the binary editor, a dead end.
 */
test('download: an archive named in a message becomes something you can take', () => {
  const h = createHarness('dl-chip');
  withZip(h);
  const chip = h.document.querySelector('#thread .dl-chip') as DomNode;
  assert.ok(chip, 'the zip should offer itself');
  assert.match(chip.textContent, /blooper-legal-drafts-2026-09-04\.zip/);
  assert.match(chip.textContent, /2\.4 MB/, 'how big it is decides whether you want it now');
});

test('download: pressing it asks the host, which is the only thing that can', () => {
  const h = createHarness('dl-ask');
  withZip(h);
  h.document.querySelector('.dl-go').dispatchEvent(new h.window.MouseEvent('click', { bubbles: true }));
  const asked = h.posted.filter((m) => m.type === 'download');
  assert.equal(asked.length, 1, 'one tap, one ask');
  assert.equal(asked[0].path, ZIP);
});

test('download: it says where the file went, since the panel cannot show it', () => {
  const h = createHarness('dl-ok');
  withZip(h);
  h.document.querySelector('.dl-go').dispatchEvent(new h.window.MouseEvent('click', { bubbles: true }));
  h.send({ type: 'downloadResult', path: ZIP, ok: true });
  assert.match(h.document.querySelector('.dl-note').textContent, /browser/i);
  assert.equal(h.document.querySelector('.dl-go').disabled, false, 'and lets you ask again');
});

test('download: a refusal is shown, not swallowed', () => {
  const h = createHarness('dl-fail');
  withZip(h);
  h.document.querySelector('.dl-go').dispatchEvent(new h.window.MouseEvent('click', { bubbles: true }));
  h.send({ type: 'downloadResult', path: ZIP, ok: false, detail: 'That file is gone.' });
  const note = h.document.querySelector('.dl-note') as DomNode;
  assert.equal(note.textContent, 'That file is gone.');
  assert.ok(note.classList.contains('failed'));
});

/** The prose around it has to survive: only the path itself is replaced. */
test('download: the sentence still reads', () => {
  const h = createHarness('dl-prose');
  withZip(h);
  const said = h.document.querySelector('#thread .user-msg').textContent;
  assert.match(said, /Zip is at/);
  assert.ok(!said.includes('/home/coder/code-workspace/blooper'), 'the raw path gives way to the chip');
});

/**
 * A picture is 320px and strands the words beside it, so it moves to its own
 * row. A chip is the size of a word and belongs where the path was.
 */
test('download: the chip stays in the sentence rather than being lifted out', () => {
  const h = createHarness('dl-inline');
  withZip(h);
  const chip = h.document.querySelector('.dl-chip') as DomNode;
  assert.notEqual(chip.parentNode.className, 'preview-row');
});

test('download: a file the host said nothing about stays plain text', () => {
  const h = createHarness('dl-unknown');
  h.send({
    type: 'replay',
    reset: true,
    hasEarlier: false,
    info: {},
    events: [persisted({ type: 'user_message', text: `Zip is at ${ZIP}` })],
  });
  assert.equal(h.document.querySelector('.dl-chip'), null, 'no vouching, no button');
});

// ---------- stepping between pictures ---------------------------------------

const SHOT2 = '/tmp/second.png';
const SHOT2_URI = 'https://file%2B.vscode-resource/tmp/second.png';

/** Two pictures in one message, so the lightbox has somewhere to go. */
function withTwoPictures(h: Harness): void {
  h.send({
    type: 'replay',
    reset: true,
    hasEarlier: false,
    info: {},
    imageUris: { [SHOT]: SHOT_URI, [SHOT2]: SHOT2_URI },
    events: [
      persisted({
        type: 'user_message',
        text: 'x',
        attachments: [
          { kind: 'image', label: 'shot.png', path: SHOT, mediaType: 'image/png' },
          { kind: 'image', label: 'second.png', path: SHOT2, mediaType: 'image/png' },
        ],
      }),
    ],
  });
}

function openPicture(h: Harness, index: number): DomNode {
  const thumbs = h.document.querySelectorAll('#thread .img-thumb');
  thumbs[index].dispatchEvent(new h.window.MouseEvent('click', { bubbles: true }));
  return h.document.querySelector('.lightbox img');
}

/** A drag across the picture, in whole: down, move, up. */
function swipe(h: Harness, node: DomNode, dx: number, dy = 0): void {
  touch(h, node, 'touchstart', [[200, 200]]);
  touch(h, node, 'touchmove', [[200 + dx, 200 + dy]]);
  touch(h, node, 'touchend', []);
}

/** The touchmove of a drag, kept so a test can ask whether it was claimed. */
function dragMove(h: Harness, node: DomNode, dx: number, dy = 0): DomNode {
  touch(h, node, 'touchstart', [[200, 200]]);
  const move = new h.window.Event('touchmove', { bubbles: true, cancelable: true });
  move.touches = [{ clientX: 200 + dx, clientY: 200 + dy }];
  node.dispatchEvent(move);
  return move;
}

/**
 * A whole drag as the document sees one.
 *
 * `changedTouches` rather than `touches`, because that is what a touchend
 * carries -- by the time a finger has lifted it is no longer touching anything,
 * so the list of current touches is empty and the one that ended is over here.
 * The lightbox's own handlers read `touches` and never needed this, which is
 * exactly why a helper that set only `touches` could not see the bug.
 */
function documentSwipe(h: Harness, node: DomNode, dx: number, dy = 0): void {
  touch(h, node, 'touchstart', [[200, 200]]);
  touch(h, node, 'touchmove', [[200 + dx, 200 + dy]]);
  const end = new h.window.Event('touchend', { bubbles: true, cancelable: true });
  end.touches = [];
  end.changedTouches = [{ clientX: 200 + dx, clientY: 200 + dy }];
  node.dispatchEvent(end);
}

/**
 * Swiping a picture turned the page and switched the editor tab with it.
 *
 * Two listeners read the same drag: the lightbox's, which steps between
 * pictures, and the document's, which asks the host to change tab. The
 * lightbox calls preventDefault(), but that stops the browser scrolling, not a
 * listener on the document -- so both fired, every time.
 */
test('lightbox: swiping a picture does not switch the editor tab', () => {
  const h = createHarness('swipe-not-tab');
  withTwoPictures(h);
  const shown = openPicture(h, 0);
  documentSwipe(h, shown, -120);
  assert.deepEqual(
    h.posted.filter((m) => m.type === 'switchTab'),
    [],
    'the picture was the thing being swiped',
  );
});

/** The backdrop is part of the overlay, not the transcript behind it. */
test('lightbox: swiping beside the picture does not switch the tab either', () => {
  const h = createHarness('swipe-not-tab-backdrop');
  withTwoPictures(h);
  openPicture(h, 0);
  const box = h.document.querySelector('.lightbox') as DomNode;
  documentSwipe(h, box, -120);
  assert.deepEqual(h.posted.filter((m) => m.type === 'switchTab'), []);
});

/**
 * And the gesture still works where it belongs. Without this the fix could be
 * "never switch tabs", which passes both tests above and removes the feature.
 */
test('a swipe across the transcript still switches tab', () => {
  const h = createHarness('swipe-tab-still-works');
  withTwoPictures(h);
  assert.equal(h.document.querySelector('.lightbox'), null, 'nothing is covering it');
  documentSwipe(h, h.document.getElementById('thread') as DomNode, -120);
  assert.deepEqual(
    h.posted.filter((m) => m.type === 'switchTab').map((m) => m.direction),
    ['next'],
  );
});

/** Closing the overlay hands the gesture back. */
test('once the picture is closed the swipe switches tab again', () => {
  const h = createHarness('swipe-tab-after-close');
  withTwoPictures(h);
  openPicture(h, 0);
  h.document.dispatchEvent(
    new h.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
  );
  assert.equal(h.document.querySelector('.lightbox'), null);
  documentSwipe(h, h.document.getElementById('thread') as DomNode, 120);
  assert.deepEqual(
    h.posted.filter((m) => m.type === 'switchTab').map((m) => m.direction),
    ['previous'],
  );
});

/**
 * The drag was tracked but never claimed, so the browser read it as a scroll
 * too: turning a page dragged the transcript along behind the overlay.
 */
test('lightbox: a sideways drag is taken from the browser, not shared with it', () => {
  const h = createHarness('swipe-claims');
  withTwoPictures(h);
  const shown = openPicture(h, 0);
  const move = dragMove(h, shown, -40);
  assert.equal(move.defaultPrevented, true, 'unclaimed, this same drag scrolls the page');
});

/** Claimed early: by 50px the browser has long since decided it is scrolling. */
test('lightbox: it is claimed well before the swipe itself is certain', () => {
  const h = createHarness('swipe-claims-early');
  withTwoPictures(h);
  const shown = openPicture(h, 0);
  const move = dragMove(h, shown, -15);
  assert.equal(move.defaultPrevented, true, 'waiting for the full swipe distance is too late');
  assert.equal(
    h.document.querySelector('.lightbox img').getAttribute('src'),
    SHOT_URI,
    'and claiming it must not itself turn the page',
  );
});

test('lightbox: a barely-moved finger is still a tap', () => {
  const h = createHarness('swipe-claims-tap');
  withTwoPictures(h);
  const shown = openPicture(h, 0);
  const move = dragMove(h, shown, -3);
  assert.equal(move.defaultPrevented, false, 'a tap must stay a tap, which closes the picture');
});

test('lightbox: swiping left brings the next picture in the transcript', () => {
  const h = createHarness('swipe-next');
  withTwoPictures(h);
  const shown = openPicture(h, 0);
  assert.equal(shown.getAttribute('src'), SHOT_URI);
  swipe(h, shown, -120);
  assert.equal(shown.getAttribute('src'), SHOT2_URI, 'the next picture should have come in');
});

test('lightbox: swiping right goes back up the transcript', () => {
  const h = createHarness('swipe-prev');
  withTwoPictures(h);
  const shown = openPicture(h, 1);
  swipe(h, shown, 120);
  assert.equal(shown.getAttribute('src'), SHOT_URI);
});

test('lightbox: the ends hold rather than wrapping round', () => {
  const h = createHarness('swipe-ends');
  withTwoPictures(h);
  const shown = openPicture(h, 0);
  swipe(h, shown, 120); // already the first: nowhere above it
  assert.equal(shown.getAttribute('src'), SHOT_URI, 'the first picture should have held');
  // Holding still is also what a thrown error looks like, so prove the place
  // survived it: the next swipe must go where it would have gone anyway.
  swipe(h, shown, -120);
  assert.equal(shown.getAttribute('src'), SHOT2_URI, 'the swipe off the end lost our place');
});

test('lightbox: a swipe does not also close the overlay', () => {
  const h = createHarness('swipe-not-close');
  withTwoPictures(h);
  const shown = openPicture(h, 0);
  swipe(h, shown, -120);
  // The click a drag ends in would otherwise reach the overlay, which closes.
  shown.dispatchEvent(new h.window.MouseEvent('click', { bubbles: true, detail: 1 }));
  assert.ok(h.document.querySelector('.lightbox'), 'the swipe closed the picture it turned to');
});

test('lightbox: a short drag is still a tap, not a page turn', () => {
  const h = createHarness('swipe-short');
  withTwoPictures(h);
  const shown = openPicture(h, 0);
  swipe(h, shown, -20);
  assert.equal(shown.getAttribute('src'), SHOT_URI, 'a nudge should not turn the page');
});

test('lightbox: a mostly-vertical drag is not a page turn', () => {
  const h = createHarness('swipe-vertical');
  withTwoPictures(h);
  const shown = openPicture(h, 0);
  swipe(h, shown, -60, 200);
  assert.equal(shown.getAttribute('src'), SHOT_URI, 'a scroll that landed here is not a swipe');
});

test('lightbox: the arrow keys step too', () => {
  const h = createHarness('arrow-keys');
  withTwoPictures(h);
  const shown = openPicture(h, 0);
  h.document.dispatchEvent(new h.window.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
  assert.equal(shown.getAttribute('src'), SHOT2_URI);
  h.document.dispatchEvent(new h.window.KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
  assert.equal(shown.getAttribute('src'), SHOT_URI);
});

test('lightbox: the caption follows the picture', () => {
  const h = createHarness('swipe-caption');
  withTwoPictures(h);
  const shown = openPicture(h, 0);
  swipe(h, shown, -120);
  assert.equal(h.document.querySelector('.lightbox-caption').textContent, 'second.png');
});

// ---------- video previews ---------------------------------------------------

/**
 * A generated video is the output of the work, and it was reaching the chat as
 * a file path to open in an editor. It previews like an image now: a still
 * frame that plays when pressed, rather than a player that starts on its own.
 */
const CLIP = '/tmp/clip.mp4';
const CLIP_URI = 'https://file%2B.vscode-resource/tmp/clip.mp4';

function withClip(h: Harness, text = 'here it is'): void {
  h.send({
    type: 'replay',
    reset: true,
    hasEarlier: false,
    info: {},
    imageUris: { [CLIP]: CLIP_URI },
    events: [
      persisted({
        type: 'user_message',
        text,
        attachments: [{ kind: 'file', label: 'clip.mp4', path: CLIP }],
      }),
    ],
  });
}

test('video: a clip renders a player element, not a text link', () => {
  const h = createHarness('video-thumb');
  withClip(h);
  const video = h.document.querySelector('#thread .img-thumb video');
  assert.ok(video, 'a generated clip should be watchable where it was produced');
  assert.equal(video.getAttribute('src'), CLIP_URI);
});

test('video: the preview does not play by itself', () => {
  const h = createHarness('video-no-autoplay');
  withClip(h);
  const video = h.document.querySelector('#thread .img-thumb video') as DomNode;
  assert.ok(!video.hasAttribute('autoplay'), 'a wall of clips must not all start at once');
  assert.ok(!video.hasAttribute('controls'), 'the preview is a frame, not a player');
  assert.equal(video.preload, 'metadata', 'one frame, not the whole file');
});

test('video: it is marked as playable at a glance', () => {
  const h = createHarness('video-badge');
  withClip(h);
  assert.ok(h.document.querySelector('.video-thumb .play-badge'), 'nothing says it will move');
});

test('video: clicking opens a player that starts', () => {
  const h = createHarness('video-click');
  withClip(h);
  h.document.querySelector('#thread .img-thumb').dispatchEvent(
    new h.window.MouseEvent('click', { bubbles: true }),
  );
  const player = h.document.querySelector('.lightbox video') as DomNode;
  assert.ok(player, 'the click produced no player');
  assert.equal(player.getAttribute('src'), CLIP_URI);
  assert.ok(player.autoplay, 'the click was the request to play; asking twice is silly');
  assert.ok(player.controls);
});

/**
 * A local clip is served by code-server's service worker, which answers a plain
 * fetch with the whole file -- every image preview proves that much -- but not
 * the ranged, seekable reads a media element opens with, so the element errored
 * and the preview fell back to the plain link it was meant to replace. (VS
 * Code's own video editor fails on the same file for the same reason.) The
 * bytes are fetched here and played as a blob, which needs none of that.
 */
function stubClipFetch(
  h: Harness,
  opts: { ok?: boolean } = {},
): { urls: string[] } {
  const urls: string[] = [];
  h.window.fetch = (url: string) => {
    urls.push(url);
    return Promise.resolve({ ok: opts.ok !== false, status: opts.ok === false ? 404 : 200, blob: () => Promise.resolve({ size: 4 }) });
  };
  h.window.URL.createObjectURL = (blob: unknown) => `blob:clip-${(blob as { size: number }).size}`;
  return { urls };
}

test('video: a local clip plays from a blob, not from the resource URL', async () => {
  const h = createHarness('video-blob');
  const fetched = stubClipFetch(h);
  withClip(h);
  await h.flush();
  const video = h.document.querySelector('#thread .img-thumb video') as DomNode;
  assert.ok(video, 'the clip fell back to a link instead of previewing');
  assert.deepEqual(fetched.urls, [CLIP_URI], 'the clip should be fetched once, from its resource URL');
  assert.equal(video.getAttribute('src'), 'blob:clip-4');
});

test('video: the blob is what the lightbox opens', async () => {
  const h = createHarness('video-blob-lightbox');
  stubClipFetch(h);
  withClip(h);
  await h.flush();
  h.document.querySelector('#thread .img-thumb').dispatchEvent(
    new h.window.MouseEvent('click', { bubbles: true }),
  );
  const player = h.document.querySelector('.lightbox video') as DomNode;
  assert.equal(
    player.getAttribute('src'),
    'blob:clip-4',
    'opening the resource URL would hand the player the one source it cannot play',
  );
});

/**
 * A hosted clip is already fetchable by the browser, and buffering it into
 * memory to play it would be worse. The host passes an https URL through as its
 * own URI, which is what tells it apart from a mapped local path.
 */
test('video: a hosted clip is played directly, not copied', async () => {
  const h = createHarness('video-hosted');
  const fetched = stubClipFetch(h);
  const hosted = 'https://cdn.example.com/generated.mp4';
  h.send({
    type: 'replay',
    reset: true,
    hasEarlier: false,
    info: {},
    imageUris: { [hosted]: hosted },
    events: [
      persisted({
        type: 'user_message',
        text: 'it is up',
        attachments: [{ kind: 'file', label: 'generated.mp4', path: hosted }],
      }),
    ],
  });
  await h.flush();
  const video = h.document.querySelector('#thread .img-thumb video') as DomNode;
  assert.ok(video, 'a hosted clip should preview too');
  assert.equal(video.getAttribute('src'), hosted);
  assert.deepEqual(fetched.urls, [], 'a hosted clip needs no local copy');
});

test('video: a clip that cannot be fetched falls back to the plain link', async () => {
  const h = createHarness('video-blob-fails');
  stubClipFetch(h, { ok: false });
  withClip(h);
  await h.flush();
  assert.equal(h.document.querySelector('#thread .img-thumb video'), null);
  const link = h.document.querySelector('#thread a.file-link') as DomNode;
  assert.ok(link, 'a clip that will not load must still be openable');
  assert.equal(link.getAttribute('title'), CLIP);
});

test('video: an image still opens as an image, not a player', () => {
  const h = createHarness('video-not-image');
  h.send({
    type: 'replay',
    reset: true,
    hasEarlier: false,
    info: {},
    imageUris: { [SHOT]: SHOT_URI },
    events: [
      persisted({
        type: 'user_message',
        text: 'x',
        attachments: [{ kind: 'image', label: 'shot.png', path: SHOT, mediaType: 'image/png' }],
      }),
    ],
  });
  h.document.querySelector('#thread .img-thumb').dispatchEvent(
    new h.window.MouseEvent('click', { bubbles: true }),
  );
  assert.ok(h.document.querySelector('.lightbox img'));
  assert.equal(h.document.querySelector('.lightbox video'), null);
});

// ---------------------------------------------------------------------------
// Screenshots are only shrunk once shrinking is what saves them
//
// Below twenty images the API downscales an oversized one itself and keeps
// what detail it can. Past twenty it applies a stricter limit to every image
// in the request -- including ones resent from earlier turns -- and rejects
// the ones over it. So the panel keeps full resolution until the threshold is
// in reach, rather than degrading every screenshot from the first one.
// ---------------------------------------------------------------------------

test('image count: a live image message advances the count', () => {
  const h = createHarness('imgcount-live');
  h.send({
    type: 'replay',
    reset: true,
    hasEarlier: false,
    events: [],
    info: { status: 'idle', permissionMode: 'default', imageCount: 0 },
  });
  h.send(liveEvent({
    type: 'user_message',
    text: 'look',
    attachments: [{ kind: 'image', label: 'a.png', path: '/tmp/a.png', mediaType: 'image/png' }],
  }));
  // The thumbnail path is exercised elsewhere; here it is enough that the
  // message rendered without the counter throwing on a missing attachments list.
  assert.ok(h.document.querySelector('#thread .user-msg'));
});

test('image count: a message with no attachments does not disturb the count', () => {
  const h = createHarness('imgcount-none');
  h.send({
    type: 'replay',
    reset: true,
    hasEarlier: false,
    events: [],
    info: { status: 'idle', permissionMode: 'default', imageCount: 3 },
  });
  h.send(liveEvent({ type: 'user_message', text: 'no pictures here' }));
  assert.ok(h.document.querySelector('#thread .user-msg'));
});

// ---------- the model a session is actually on -------------------------------
//
// Every session resumes: the daemon hands the SDK a session id, and a resumed
// conversation continues on the model recorded in its own transcript. A model
// chosen while the session sat idle therefore never applied, and the panel --
// having only the stored preference -- displayed it as fact. A real tab showed
// "default" checked above a reply that said, in words, "I'm Opus 5".

const MODELS = [
  { value: 'default', displayName: 'Default (recommended)', resolvedModel: 'claude-opus-5-5[1m]' },
  { value: 'opus[1m]', displayName: 'Opus (1M context)', resolvedModel: 'claude-opus-5-5[1m]' },
  { value: 'sonnet', displayName: 'Sonnet', resolvedModel: 'claude-sonnet-5' },
];

function openModelMenu(h: Harness): string[] {
  h.document
    .getElementById('model-pill')
    .dispatchEvent(new h.window.MouseEvent('click', { bubbles: true }));
  return [...h.document.querySelectorAll('.menu-item')].map((i: DomNode) => i.textContent);
}

function pill(h: Harness): string {
  return h.document.getElementById('model-pill-label').textContent;
}

/** info reaches the panel on a replay, which is how the daemon sends it. */
function sendInfo(h: Harness, info: Record<string, unknown>): void {
  h.send({
    type: 'replay',
    reset: true,
    hasEarlier: false,
    events: [],
    info: { status: 'idle', permissionMode: 'default', ...info },
  });
}

/** The bug, exactly as photographed. */
test('model: a resumed session shows what it is running, not "default"', () => {
  const h = createHarness('model-truth');
  h.send({ type: 'models', models: MODELS });
  sendInfo(h, { model: '', activeModel: 'claude-opus-5' });
  assert.doesNotMatch(
    pill(h),
    /default/,
    'the tab claimed a model nobody had checked; it was answering from Opus 5',
  );
  assert.match(pill(h), /claude-opus-5/);
});

/** A resolved id the probe knows is shown by its name, not its id. */
test('model: a known resolved id is named', () => {
  const h = createHarness('model-truth-named');
  h.send({ type: 'models', models: MODELS });
  sendInfo(h, { model: '', activeModel: 'claude-sonnet-5' });
  assert.match(pill(h), /Sonnet/);
});

/** With nothing running yet there is nothing to report, and no claim is made. */
test('model: before the SDK says anything, the pill still reads default', () => {
  const h = createHarness('model-truth-unknown');
  h.send({ type: 'models', models: MODELS });
  sendInfo(h, { model: '' });
  assert.equal(pill(h), 'default');
});

/** A chosen model is the label; the preference is what you picked. */
test('model: an explicit choice is shown as itself', () => {
  const h = createHarness('model-truth-chosen');
  h.send({ type: 'models', models: MODELS });
  sendInfo(h, { model: 'sonnet', activeModel: 'claude-sonnet-5' });
  assert.match(pill(h), /Sonnet/);
});

/**
 * The menu entry too. "default" as a bare word asserted a model; naming what it
 * resolves to here turns the claim into a report.
 */
test('model menu: the default entry says what default currently is', () => {
  const h = createHarness('model-menu-truth');
  h.send({ type: 'models', models: MODELS });
  sendInfo(h, { model: '', activeModel: 'claude-opus-5' });
  const labels = openModelMenu(h);
  assert.ok(
    labels.some((l: string) => /default \(claude-opus-5\)/.test(l)),
    labels.join(' | '),
  );
});

test('model menu: with a model chosen, the default entry makes no claim', () => {
  const h = createHarness('model-menu-chosen');
  h.send({ type: 'models', models: MODELS });
  sendInfo(h, { model: 'sonnet', activeModel: 'claude-sonnet-5' });
  const labels = openModelMenu(h);
  assert.ok(labels.some((l: string) => l.trim() === 'default'), labels.join(' | '));
});

// ---------- the composer takes pictures from the keyboard ------------------
//
// Gboard inserts images through Android's rich-content API, and only into a
// field that declares it accepts them. Firefox declares that for contenteditable
// alone ("contenteditable allows image insertion", GeckoEditable.java); a
// <textarea> gets the type hint "textarea" and Gboard answers "Firefox does not
// support image pasting here". Chrome draws the same line. The picture then
// arrives as an ordinary paste.

test('composer: the real panel uses an editable div, never a textarea', () => {
  const panel = fs.readFileSync(path.join(__dirname, '..', 'src', 'chatPanel.ts'), 'utf8');
  assert.match(panel, /<div id="input" contenteditable="true"/, 'rich, or release Firefox drops the picture');
  assert.doesNotMatch(panel, /<textarea id="input"/, 'a textarea cannot be handed images by the keyboard');
});

test('composer: reads and writes like the textarea it replaced', () => {
  const h = createHarness('composer-value');
  const box = h.document.getElementById('input');
  box.value = 'hello\nworld';
  assert.equal(box.value, 'hello\nworld');
  box.textContent = 'typed\n';
  assert.equal(box.value, 'typed', "the editor's trailing line break is not the person's");
  box.value = '';
  assert.equal(box.textContent, '');
});

/** An emptied editor keeps a stray line break, which would hide the placeholder. */
test('composer: emptied by hand, it is really empty again', () => {
  const h = createHarness('composer-empty');
  const box = h.document.getElementById('input');
  box.innerHTML = '<br>';
  box.dispatchEvent(new h.window.Event('input', { bubbles: true }));
  assert.equal(box.childNodes.length, 0, 'the placeholder only shows on :empty');
});

function pasteEvent(h: Harness, clipboardData: unknown): DomNode {
  const ev = new h.window.Event('paste', { bubbles: true, cancelable: true });
  ev.clipboardData = clipboardData;
  return ev;
}

test('composer: a pasted picture becomes an upload, not text', async () => {
  const h = createHarness('composer-image');
  const box = h.document.getElementById('input');
  const file = new (h.window as unknown as { File: typeof File }).File([new Uint8Array([137, 80, 78, 71])], 'image.png', { type: 'image/png' });
  const ev = pasteEvent(h, { files: [file], items: [], getData: () => '' });
  box.dispatchEvent(ev);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(ev.defaultPrevented, true);
  assert.ok(h.posted.some((m) => m.type === 'uploadBegin'), JSON.stringify(h.posted.map((m) => m.type)));
  assert.equal(box.value, '');
});

/** A keyboard-inserted picture may be listed only among the items. */
test('composer: a picture offered only as an item is still taken', async () => {
  const h = createHarness('composer-image-item');
  const box = h.document.getElementById('input');
  const file = new (h.window as unknown as { File: typeof File }).File([new Uint8Array([1])], 'image.png', { type: 'image/png' });
  const ev = pasteEvent(h, { files: [], items: [{ kind: 'file', getAsFile: () => file }], getData: () => '' });
  box.dispatchEvent(ev);
  await new Promise((r) => setTimeout(r, 50));
  assert.ok(h.posted.some((m) => m.type === 'uploadBegin'));
});

/**
 * Measured on the phone, release Firefox 158: the keyboard's picture arrived as a
 * paste carrying 72 characters of text/plain -- whatever was on the system
 * clipboard -- and the picture was the paste's default action. Cancelling a text
 * paste to insert it "as plain text" cancelled the picture with it.
 */
test('composer: a paste carrying text is never cancelled (it may be the keyboard picture)', () => {
  const h = createHarness('composer-text-not-cancelled');
  const box = h.document.getElementById('input');
  const ev = pasteEvent(h, { files: [], items: [{ kind: 'string', type: 'text/plain' }], getData: (t: string) => (t === 'text/plain' ? 'x'.repeat(72) : '') });
  box.dispatchEvent(ev);
  assert.equal(ev.defaultPrevented, false, 'cancelling this is what lost the picture');
});

function pasted(h: Harness, html: string): DomNode {
  const box = h.document.getElementById('input');
  box.innerHTML = html;
  const ev = new h.window.Event('input', { bubbles: true });
  ev.inputType = 'insertFromPaste';
  box.dispatchEvent(ev);
  return box;
}

/** The editor is rich so the picture can land; whatever else a paste brings is made plain. */
test('composer: formatting a paste brought in is stripped, the words kept', () => {
  const h = createHarness('composer-flatten');
  const box = pasted(h, '<b>bold</b> <i>and</i> <a href="x">link</a>');
  assert.equal(box.querySelectorAll('*').length, 0, 'no markup left in the composer');
  assert.equal(box.value, 'bold and link');
});

test('composer: line breaks survive the flattening', () => {
  const h = createHarness('composer-flatten-lines');
  const box = pasted(h, '<div>one</div><div><span style="color:red">two</span></div>');
  assert.equal(box.querySelectorAll('*').length, 0);
  assert.match(box.value, /one[\s\S]*two/);
});

/** Typing is not pasting: the editor's own line structure is left alone while you type. */
test('composer: typing is never flattened', () => {
  const h = createHarness('composer-no-flatten-typing');
  const box = h.document.getElementById('input');
  // A rich editor types new lines as <div>s; rebuilding them on every keystroke
  // would throw the caret to the end while you type.
  box.innerHTML = '<div>a</div><div>b</div>';
  const ev = new h.window.Event('input', { bubbles: true });
  ev.inputType = 'insertText';
  box.dispatchEvent(ev);
  assert.equal(box.innerHTML, '<div>a</div><div>b</div>');
});

/**
 * Release Firefox: a keyboard picture fires a paste whose data is empty, and the
 * picture exists only in what the editor inserts next. Cancelling this paste
 * would cancel the picture -- the first version of this fix did exactly that.
 */
test('composer: an empty paste is left for the editor to insert the picture', () => {
  const h = createHarness('composer-empty-paste');
  const box = h.document.getElementById('input');
  const ev = pasteEvent(h, { files: [], items: [], getData: () => '' });
  box.dispatchEvent(ev);
  assert.equal(ev.defaultPrevented, false);
});

/** What release Firefox inserts: <img src="data:image/png;base64,...">. It becomes an upload. */
test('composer: a picture the editor inserted becomes an upload and leaves the text', async () => {
  const h = createHarness('composer-lift');
  const box = h.document.getElementById('input');
  box.innerHTML = 'see this <img src="data:image/png;base64,iVBORw0KGgo=">';
  box.dispatchEvent(new h.window.Event('input', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 50));
  assert.ok(h.posted.some((m) => m.type === 'uploadBegin'), JSON.stringify(h.posted.map((m) => m.type)));
  assert.equal(box.querySelector('img'), null, 'the picture is an attachment now, not part of the text');
  assert.equal(box.value, 'see this ');
});

/**
 * The × is a real control: it says what it removes, and the full name is
 * reachable when the chip shows only the start of it. (Where it sits and
 * whether a finger can hit it is layout, measured in a real browser.)
 */
test('attachment chip: the remove button names what it removes', () => {
  const h = createHarness('chip-label');
  const name = '1792565694870-keyboard-1792565692138-0.jpg';
  h.send({ type: 'attachments', items: [{ kind: 'image', label: name }] });
  const x = h.document.querySelector('#chips .chip-x');
  assert.ok(x, 'every chip has a remove button');
  assert.equal(x.getAttribute('aria-label'), `Remove ${name}`);
  assert.equal(h.document.querySelector('#chips .chip-label').title, name);
});

/**
 * Order matters, measured on the phone: Gboard's picture arrived only when the
 * paste's clipboardData.types was read before anything touched .files or
 * .items (Firefox 158 on Android: 0 of 2 without it, 3 of 3 with it).
 */
test('composer: a paste reads clipboardData.types before .files or .items', () => {
  const h = createHarness('composer-types-first');
  const box = h.document.getElementById('input');
  const order: string[] = [];
  const data = {
    get types() { order.push('types'); return ['text/plain']; },
    get files() { order.push('files'); return []; },
    get items() { order.push('items'); return []; },
    getData: () => '',
  };
  box.dispatchEvent(pasteEvent(h, data));
  assert.equal(order[0], 'types', `read in the order ${order.join(', ')}`);
});

// ---------------------------------------------------------------------------
// Thinking: a collapsed card that streams its latest line, opens on a click,
// and is settled (not duplicated) by the finished block.
// ---------------------------------------------------------------------------

test('thinking streams into one collapsed card that opens on a click and is settled by the finished block', () => {
  const h = createHarness();
  h.send({ type: 'thinkingDelta', text: 'Reading the draft.\nComparing the three ' });
  h.send({ type: 'thinkingDelta', text: 'versions' });
  const cards = () => h.document.querySelectorAll('.thinking-card');
  assert.equal(cards().length, 1);
  const card = cards()[0];
  assert.equal(card.querySelector('.tool-name')?.textContent, 'Thinking');
  assert.equal(card.querySelector('.tool-desc')?.textContent, 'Comparing the three versions');
  assert.ok(card.querySelector('.dot.spin'), 'live thinking pulses');
  assert.ok(!card.classList.contains('open'), 'collapsed until clicked');

  (card.querySelector('.tool-head') as unknown as { click(): void }).click();
  assert.ok(card.classList.contains('open'));
  assert.match(card.querySelector('.thinking-body')?.textContent ?? '', /Comparing the three versions/);

  h.send(liveEvent({ type: 'thinking', text: '**Reading the draft.** Comparing the three versions.' }));
  assert.equal(cards().length, 1, 'the finished block settles the live card');
  assert.ok(card.classList.contains('open'), 'stays open as you left it');
  assert.ok(!card.querySelector('.dot.spin'));
  assert.equal(card.querySelector('.tool-desc')?.textContent, 'Reading the draft. Comparing the three versions.');
  assert.ok(card.querySelector('.thinking-body .md'), 'the finished text goes through the markdown renderer');
});

test('thinking from history is a collapsed card; a stopped turn keeps what streamed', () => {
  const h = createHarness();
  h.send(liveEvent({ type: 'thinking', text: 'Earlier thought.' }));
  const card = h.document.querySelector('.thinking-card');
  assert.ok(card && !card.classList.contains('open'));

  h.send({ type: 'thinkingDelta', text: 'Half a thought' });
  h.send(liveEvent({ type: 'status', status: 'idle' }));
  const all = h.document.querySelectorAll('.thinking-card');
  assert.equal(all.length, 2);
  assert.ok(!all[1].querySelector('.dot.spin'), 'no longer pulsing once the turn stopped');
  // The next turn's thinking starts a card of its own.
  h.send({ type: 'thinkingDelta', text: 'New turn' });
  assert.equal(h.document.querySelectorAll('.thinking-card').length, 3);
});

test('only the newest thinking card is shown, the earlier ones hidden', () => {
  const h = createHarness();
  const shown = () =>
    (Array.from(h.document.querySelectorAll('.thinking-card')) as Array<{
      classList: { contains(name: string): boolean };
      querySelector(sel: string): { textContent: string | null } | null;
    }>)
      .filter((c) => !c.classList.contains('superseded'))
      .map((c) => c.querySelector('.tool-desc')?.textContent);
  h.send(liveEvent({ type: 'thinking', text: 'First thought.' }));
  h.send(liveEvent({ type: 'assistant_text', text: 'answer' }));
  h.send(liveEvent({ type: 'thinking', text: 'Second thought.' }));
  assert.deepEqual(shown(), ['Second thought.']);
  h.send({ type: 'thinkingDelta', text: 'Third, live' });
  assert.deepEqual(shown(), ['Third, live']);
  h.send(liveEvent({ type: 'thinking', text: 'Third, done.' }));
  assert.deepEqual(shown(), ['Third, done.']);
});

test('upload: several chunks travel at once, and each ack sends the next', async () => {
  const h = createHarness('upload-window');
  const box = h.document.getElementById('input');
  // ~6 MB: twelve chunks of ~512 KB.
  const file = new (h.window as unknown as { File: typeof File }).File([new Uint8Array(6 * 1024 * 1024)], 'big.pdf', { type: 'application/pdf' });
  box.dispatchEvent(pasteEvent(h, { files: [file], items: [], getData: () => '' }));
  for (let i = 0; i < 100 && !h.posted.some((m) => m.type === 'uploadBegin'); i++) await new Promise((r) => setTimeout(r, 20));
  const begin = h.posted.find((m) => m.type === 'uploadBegin') as { uploadId: string; chunks: number };
  assert.equal(begin.chunks, 12);
  const sent = () => h.posted.filter((m) => m.type === 'uploadChunk').map((m) => (m as { index: number }).index);
  assert.deepEqual(sent(), [0, 1, 2, 3, 4, 5, 6, 7], 'a window of eight goes out before any ack');
  h.send({ type: 'uploadAck', uploadId: begin.uploadId, received: 1, total: 12 });
  assert.deepEqual(sent().slice(8), [8], 'one ack, one more chunk');
  for (let r = 2; r <= 12; r++) h.send({ type: 'uploadAck', uploadId: begin.uploadId, received: r, total: 12 });
  assert.deepEqual([...sent()].sort((a, b) => a - b), [...Array(12).keys()], 'every chunk sent exactly once');
});


// ---------- engines: Claude and Gemini (Antigravity) ------------------------

const GEMINI_MODELS = [
  { value: 'gemini-4-neon', displayName: 'Gemini 4 Neon', effortLevels: ['low', 'medium', 'high', 'xhigh'] },
  { value: 'gemini-4-carbon', displayName: 'Gemini 4 Carbon', effortLevels: ['low', 'medium', 'high'] },
  { value: 'gemini-pro-orchestrator', displayName: 'Orchestrator (Carbon)', effortLevels: [] },
];

/** Messages are built in the webview's realm; compare them as data. */
function plain(v: unknown): unknown {
  return JSON.parse(JSON.stringify(v));
}

function menuTitles(h: Harness): string[] {
  return [...h.document.querySelectorAll('.model-menu .menu-title')].map((t: DomNode) => t.textContent);
}

function clickItem(h: Harness, label: string): void {
  const item = [...h.document.querySelectorAll('.model-menu .menu-item')].find(
    (i: DomNode) => i.textContent.replace('✓', '').trim() === label,
  ) as DomNode;
  assert.ok(item, `no menu item "${label}"`);
  item.dispatchEvent(new h.window.MouseEvent('click', { bubbles: true }));
}

test('engine menu: absent until Antigravity is signed in', () => {
  const h = createHarness('engine-hidden');
  h.send({ type: 'models', models: MODELS });
  sendInfo(h, { model: 'sonnet' });
  openModelMenu(h);
  assert.ok(!menuTitles(h).includes('Engine'), menuTitles(h).join(' | '));
});

test('engine menu: once signed in, a Claude chat can move to Gemini', () => {
  const h = createHarness('engine-move');
  h.send({ type: 'models', models: MODELS });
  sendInfo(h, { model: 'sonnet', engine: 'claude' });
  h.send({ type: 'gemini', ready: true, models: GEMINI_MODELS });
  openModelMenu(h);
  assert.equal(menuTitles(h)[0], 'Engine');
  clickItem(h, 'Gemini');
  assert.deepEqual(plain(h.posted.filter((m) => m.type === 'setEngine')), [{ type: 'setEngine', engine: 'gemini' }]);
});

test('engine menu: on Gemini the models and effort are Gemini’s, with no account, and Orchestrators hide effort', () => {
  const h = createHarness('engine-gemini-menu');
  h.send({ type: 'models', models: MODELS });
  h.send({ type: 'accounts', accounts: [{ name: 'default', configDir: null, active: true, signedIn: true }] });
  h.send({ type: 'gemini', ready: true, models: GEMINI_MODELS });
  sendInfo(h, { engine: 'gemini', model: 'gemini-4-neon', effort: 'xhigh', account: 'default', accountDir: null });
  assert.equal(pill(h), 'Gemini 4 Neon · xhigh');
  const labels = openModelMenu(h).map((l) => l.replace('✓', '').trim());
  assert.deepEqual(menuTitles(h), ['Engine', 'Model', 'Effort']);
  assert.ok(labels.includes('Gemini 4 Carbon'), labels.join(' | '));
  assert.ok(labels.includes('xhigh'), labels.join(' | '));
  assert.ok(!labels.includes('Sonnet'), 'a Claude model offered on a Gemini chat');
  // Switching to Carbon drops unsupported xhigh and keeps the menu open for effort picking.
  clickItem(h, 'Gemini 4 Carbon');
  assert.deepEqual(plain(h.posted.filter((m) => m.type === 'setOptions').at(-1)), { type: 'setOptions', model: 'gemini-4-carbon' });
  assert.equal(pill(h), 'Gemini 4 Carbon');
  assert.deepEqual(menuTitles(h), ['Engine', 'Model', 'Effort']);
  const carbonLabels = [...h.document.querySelectorAll('.model-menu .menu-item')].map((i: DomNode) => i.textContent.replace('✓', '').trim());
  assert.ok(!carbonLabels.includes('xhigh'), 'Carbon stops at high');
  clickItem(h, 'medium');
  assert.deepEqual(plain(h.posted.filter((m) => m.type === 'setOptions').at(-1)), { type: 'setOptions', effort: 'medium' });
  assert.equal(pill(h), 'Gemini 4 Carbon · medium');
  // Switching to an Orchestrator hides Effort and clears effort from the pill.
  openModelMenu(h);
  clickItem(h, 'Orchestrator (Carbon)');
  assert.equal(pill(h), 'Orchestrator (Carbon)');
  openModelMenu(h);
  assert.deepEqual(menuTitles(h), ['Engine', 'Model']);
});

test('engine: a move made elsewhere switches the pill to that engine’s model', () => {
  const h = createHarness('engine-follow');
  h.send({ type: 'models', models: MODELS });
  h.send({ type: 'gemini', ready: true, models: GEMINI_MODELS });
  sendInfo(h, { engine: 'claude', model: 'sonnet' });
  assert.match(pill(h), /Sonnet/);
  h.send({ type: 'chatEngine', engine: 'gemini', model: '', activeModel: 'gemini-4-neon', effort: 'high' });
  assert.equal(pill(h), 'Gemini 4 Neon · high');
  h.send({ type: 'chatEngine', engine: 'claude', model: 'sonnet', activeModel: '', effort: 'high' });
  assert.match(pill(h), /Sonnet/);
});

test('out of Claude everywhere: the notice offers to continue on Gemini', () => {
  const h = createHarness('gemini-fallback');
  h.send(liveEvent({ type: 'status', status: 'error', detail: 'Rate limit reached on every account.', action: 'gemini' }));
  const button = h.document.querySelector('.notice-action');
  assert.notEqual(button, null);
  assert.equal(button.textContent, 'Continue on Gemini');
  button.dispatchEvent(new h.window.MouseEvent('click', { bubbles: true }));
  assert.deepEqual(plain(h.posted.filter((m) => m.type === 'setEngine')), [{ type: 'setEngine', engine: 'gemini' }]);
  assert.equal(button.disabled, true);
});

test('out of Gemini quota with a Claude account free: the notice offers to continue on Claude', () => {
  const h = createHarness('claude-fallback');
  h.send(liveEvent({ type: 'status', status: 'error', detail: "Gemini's quota is used up. Waiting until 2026-12-10T03:00:00.000Z, then continuing automatically.", action: 'claude' }));
  const button = h.document.querySelector('.notice-action');
  assert.notEqual(button, null);
  assert.equal(button.textContent, 'Continue on Claude');
  button.dispatchEvent(new h.window.MouseEvent('click', { bubbles: true }));
  assert.deepEqual(plain(h.posted.filter((m) => m.type === 'setEngine')), [{ type: 'setEngine', engine: 'claude' }]);
});

test('a chat moving between engines says so in the thread', () => {
  const h = createHarness('engine-move-notice');
  h.send(liveEvent({ type: 'status', status: 'idle', detail: 'Now on Gemini.' }));
  const notes = [...h.document.querySelectorAll('.engine-move')].map((n: DomNode) => n.textContent);
  assert.deepEqual(notes, ['Now on Gemini.']);
});

// ---------- Gemini accounts, quota labels, and inline sign-in card -----------

function findMenuRow(h: Harness, substring: string): DomNode {
  return [...h.document.querySelectorAll('.model-menu .menu-item')].find((el: DomNode) =>
    (el.textContent ?? '').includes(substring),
  );
}

test('Engine section shows Gemini quota when ready and inline Sign in when installed but unsigned', () => {
  const unsigned = createHarness('gemini-engine-unsigned');
  unsigned.send({ type: 'gemini', ready: false, installed: true, models: [] });
  sendInfo(unsigned, { engine: 'claude' });
  openModelMenu(unsigned);
  const signInRow = findMenuRow(unsigned, 'Gemini — not signed in');
  assert.ok(signInRow, 'installed unsigned Gemini offers direct sign-in in Engine menu');
  signInRow.dispatchEvent(new unsigned.window.MouseEvent('click', { bubbles: true }));
  assert.deepEqual(plain(unsigned.posted.find((m) => m.type === 'addGeminiAccount')), { type: 'addGeminiAccount' });

  const signed = createHarness('gemini-engine-signed');
  signed.send({
    type: 'gemini',
    ready: true,
    installed: true,
    models: GEMINI_MODELS,
    quotaLabel: '7d 100% left',
    exhausted: false,
  });
  sendInfo(signed, { engine: 'gemini' });
  openModelMenu(signed);
  const readyRow = findMenuRow(signed, 'Gemini · 7d 100% left');
  assert.ok(readyRow, 'ready Gemini displays tightest quota beside Engine entry');
});

test('Gemini account section lists Google accounts, per-chat vs global switching, and add action', () => {
  const h = createHarness('gemini-accounts-menu');
  h.send({
    type: 'gemini',
    ready: true,
    installed: true,
    models: GEMINI_MODELS,
    quotaLabel: '7d 90% left',
  });
  h.send({
    type: 'geminiAccounts',
    accounts: [
      {
        name: 'default',
        configDir: null,
        active: true,
        signedIn: true,
        email: 'one@example.com',
        usageLabel: '7d 90% left',
        exhausted: false,
      },
      {
        name: 'work',
        configDir: '/home/u/.gemini-accounts/work',
        active: false,
        signedIn: true,
        email: 'work@example.com',
        usageLabel: '7d 50% left · 1h ago',
        exhausted: false,
      },
    ],
  });
  sendInfo(h, {
    engine: 'gemini',
    geminiAccount: 'default',
    geminiAccountDir: null,
  });

  openModelMenu(h);
  assert.ok(menuTitles(h).includes('Account for this chat'));
  const defaultRow = findMenuRow(h, 'defaultone@example.com');
  const workRow = findMenuRow(h, 'workwork@example.com');
  const everyChatRow = findMenuRow(h, 'Every chat on default');
  const addRow = findMenuRow(h, 'Log in to another Google account');
  assert.ok(defaultRow && workRow && everyChatRow && addRow);
  assert.equal(ticked(h).some((t) => t.includes('defaultone@example.com')), true);

  // Switch only this chat to work
  workRow.dispatchEvent(new h.window.MouseEvent('click', { bubbles: true }));
  assert.deepEqual(
    plain(h.posted.find((m) => m.type === 'setSessionGeminiAccount')),
    { type: 'setSessionGeminiAccount', configDir: '/home/u/.gemini-accounts/work' },
  );

  // Push update reflects new chatGeminiAccount in menu tick
  h.send({
    type: 'chatGeminiAccount',
    account: 'work',
    accountDir: '/home/u/.gemini-accounts/work',
  });
  openModelMenu(h);
  assert.ok(ticked(h).some((t) => t.includes('workwork@example.com')));

  // Make work the global default for every chat
  const everyWork = findMenuRow(h, 'Every chat on work');
  assert.ok(everyWork);
  everyWork.dispatchEvent(new h.window.MouseEvent('click', { bubbles: true }));
  assert.deepEqual(
    plain(h.posted.find((m) => m.type === 'setGeminiAccount')),
    { type: 'setGeminiAccount', configDir: '/home/u/.gemini-accounts/work' },
  );

  // Add another Google account triggers addGeminiAccount
  openModelMenu(h);
  findMenuRow(h, 'Log in to another Google account').dispatchEvent(new h.window.MouseEvent('click', { bubbles: true }));
  assert.ok(h.posted.some((m) => m.type === 'addGeminiAccount'));
});

test('inline Gemini login card submits and cancels with engine: gemini', () => {
  const h = createHarness('gemini-inline-login');
  h.send({
    type: 'loginPrompt',
    engine: 'gemini',
    loginId: 'gem-login-1',
    name: 'work',
    url: 'https://accounts.google.com/o/oauth2/v2/auth?x=1',
  });

  const title = h.document.querySelector('.login-title')?.textContent ?? '';
  assert.match(title, /Gemini "work"/);
  const input = h.document.querySelector('.login-input');
  const submit = h.document.querySelector('.login-submit');
  input.value = 'http://localhost:9999/callback?code=abc';
  submit.dispatchEvent(new h.window.MouseEvent('click', { bubbles: true }));
  assert.deepEqual(
    plain(h.posted.find((m) => m.type === 'loginCode')),
    { type: 'loginCode', loginId: 'gem-login-1', code: 'http://localhost:9999/callback?code=abc', engine: 'gemini' },
  );

  // Opening a fresh prompt and clicking Cancel posts loginCancel with engine: gemini
  h.send({
    type: 'loginPrompt',
    engine: 'gemini',
    loginId: 'gem-login-2',
    name: 'default',
    url: 'https://accounts.google.com/o/oauth2/v2/auth?x=2',
  });
  const cancel = h.document.querySelector('.login-cancel');
  cancel.dispatchEvent(new h.window.MouseEvent('click', { bubbles: true }));
  assert.deepEqual(
    plain(h.posted.find((m) => m.type === 'loginCancel')),
    { type: 'loginCancel', loginId: 'gem-login-2', engine: 'gemini' },
  );
  assert.equal(h.document.querySelector('.login-card'), null);
});

test('a chat on Gemini never shows its Claude account ticked among the Google accounts', () => {
  // An older server sends `account` (Claude) and no `geminiAccount`: the Google
  // list must fall back to the server-wide active tick, not borrow the Claude name.
  const h = createHarness('gemini-accounts-no-claude-borrow');
  h.send({ type: 'gemini', ready: true, installed: true, models: GEMINI_MODELS });
  h.send({
    type: 'geminiAccounts',
    accounts: [
      { name: 'default', configDir: null, active: false, signedIn: true, email: 'one@example.com' },
      { name: 'work', configDir: '/home/u/.gemini-accounts/work', active: true, signedIn: true, email: 'two@example.com' },
    ],
  });
  sendInfo(h, { engine: 'gemini', account: 'default', accountDir: null });
  openModelMenu(h);
  assert.ok(menuTitles(h).includes('Account'), 'no per-chat Google account known: the server-wide list');
  const tickedRows = ticked(h);
  assert.ok(tickedRows.some((t) => t.includes('worktwo@example.com')));
  assert.ok(!tickedRows.some((t) => t.includes('defaultone@example.com')));
});

// ---------- Codex: the third engine ------------------------------------------

const CODEX_MODELS = [
  { value: 'gpt-6-codex', displayName: 'GPT-6 Codex', effortLevels: ['low', 'medium', 'high', 'xhigh'] },
  { value: 'gpt-6-codex-mini', displayName: 'GPT-6 Codex Mini', effortLevels: ['low', 'medium'] },
];

const CODEX_ACCOUNTS = [
  { name: 'default', configDir: null, active: true, signedIn: true, email: 'me@example.com', usageLabel: '5h 21%', exhausted: false, reservePercent: 0 },
  { name: 'work', configDir: '/home/u/.codex-accounts/work', active: false, signedIn: true, email: 'work@example.com', usageLabel: '7d 80% · 1h ago', exhausted: false, reservePercent: 30 },
];

function menuLabels(h: Harness): string[] {
  return [...h.document.querySelectorAll('.model-menu .menu-item')].map((i: DomNode) => i.textContent.replace('✓', '').trim());
}

function click(h: Harness, node: DomNode): void {
  node.dispatchEvent(new h.window.MouseEvent('click', { bubbles: true }));
}

test('engine menu: three engines, and a Claude chat can move to Codex', () => {
  const h = createHarness('codex-engine-move');
  h.send({ type: 'models', models: MODELS });
  sendInfo(h, { model: 'sonnet', engine: 'claude' });
  h.send({ type: 'gemini', ready: true, models: GEMINI_MODELS });
  h.send({ type: 'codex', ready: true, installed: true, models: CODEX_MODELS, quotaLabel: '5h 21%' });
  openModelMenu(h);
  assert.equal(menuTitles(h)[0], 'Engine');
  const labels = menuLabels(h);
  assert.deepEqual(labels.slice(0, 3), ['Claude', 'Gemini', 'Codex · 5h 21%']);
  clickItem(h, 'Codex · 5h 21%');
  assert.deepEqual(plain(h.posted.filter((m) => m.type === 'setEngine')), [{ type: 'setEngine', engine: 'codex' }]);
});

test('engine menu: Codex alone is enough to offer the choice, and Gemini stays out of it', () => {
  const h = createHarness('codex-engine-only');
  h.send({ type: 'models', models: MODELS });
  sendInfo(h, { model: 'sonnet', engine: 'claude' });
  h.send({ type: 'codex', ready: true, installed: true, models: CODEX_MODELS });
  openModelMenu(h);
  const labels = menuLabels(h);
  assert.equal(menuTitles(h)[0], 'Engine');
  assert.ok(labels.includes('Codex'), labels.join(' | '));
  assert.ok(!labels.some((l) => l.startsWith('Gemini')), 'Gemini listed with no Antigravity on the server');
});

test('engine menu: Codex installed but signed out offers the sign-in', () => {
  const h = createHarness('codex-engine-unsigned');
  h.send({ type: 'codex', ready: false, installed: true, models: [] });
  sendInfo(h, { engine: 'claude' });
  openModelMenu(h);
  const row = findMenuRow(h, 'Codex — not signed in');
  assert.ok(row, 'installed unsigned Codex offers direct sign-in in the Engine menu');
  click(h, row);
  assert.deepEqual(plain(h.posted.find((m) => m.type === 'addCodexAccount')), { type: 'addCodexAccount' });
});

test('engine menu: a used-up Codex limit is marked', () => {
  const h = createHarness('codex-engine-exhausted');
  h.send({ type: 'codex', ready: true, installed: true, models: CODEX_MODELS, quotaLabel: '5h 100%', exhausted: true });
  sendInfo(h, { engine: 'claude' });
  openModelMenu(h);
  assert.ok(findMenuRow(h, 'Codex · 5h 100%').classList.contains('quota-exhausted'));
});

test('on Codex the models and effort are Codex’s, never Claude’s or Gemini’s', () => {
  const h = createHarness('codex-models');
  h.send({ type: 'models', models: MODELS });
  h.send({ type: 'gemini', ready: true, models: GEMINI_MODELS });
  h.send({ type: 'codex', ready: true, installed: true, models: CODEX_MODELS });
  sendInfo(h, { engine: 'codex', model: 'gpt-6-codex', effort: 'xhigh' });
  assert.equal(pill(h), 'GPT-6 Codex · xhigh');
  openModelMenu(h);
  const labels = menuLabels(h);
  assert.deepEqual(menuTitles(h), ['Engine', 'Model', 'Effort']);
  assert.ok(labels.includes('GPT-6 Codex Mini'), labels.join(' | '));
  assert.ok(!labels.includes('Sonnet'), 'a Claude model offered on a Codex chat');
  assert.ok(!labels.includes('Gemini 4 Neon'), 'a Gemini model offered on a Codex chat');
  // The mini stops at medium: xhigh goes, and the menu stays open for effort.
  clickItem(h, 'GPT-6 Codex Mini');
  assert.deepEqual(plain(h.posted.filter((m) => m.type === 'setOptions').at(-1)), { type: 'setOptions', model: 'gpt-6-codex-mini' });
  assert.equal(pill(h), 'GPT-6 Codex Mini');
  assert.ok(!menuLabels(h).includes('xhigh'), 'the mini stops at medium');
  clickItem(h, 'medium');
  assert.deepEqual(plain(h.posted.filter((m) => m.type === 'setOptions').at(-1)), { type: 'setOptions', effort: 'medium' });
  assert.equal(pill(h), 'GPT-6 Codex Mini · medium');
});

test('engine: a move to Codex made elsewhere switches the pill to Codex’s model', () => {
  const h = createHarness('codex-engine-follow');
  h.send({ type: 'models', models: MODELS });
  h.send({ type: 'codex', ready: true, installed: true, models: CODEX_MODELS });
  sendInfo(h, { engine: 'claude', model: 'sonnet' });
  h.send({ type: 'chatEngine', engine: 'codex', model: '', activeModel: 'gpt-6-codex', effort: 'high' });
  assert.equal(pill(h), 'GPT-6 Codex · high');
  h.send({ type: 'chatEngine', engine: 'codex', model: '', activeModel: '', effort: '' });
  assert.equal(pill(h), 'Codex');
});

test('Codex accounts: per-chat and every-chat switching, and adding a ChatGPT account', () => {
  const h = createHarness('codex-accounts-menu');
  h.send({ type: 'codex', ready: true, installed: true, models: CODEX_MODELS, quotaLabel: '5h 21%' });
  h.send({ type: 'codexAccounts', accounts: CODEX_ACCOUNTS });
  sendInfo(h, { engine: 'codex', codexAccount: 'default', codexAccountDir: null });
  openModelMenu(h);
  assert.ok(menuTitles(h).includes('Account for this chat'));
  assert.ok(ticked(h).some((t) => t.includes('defaultme@example.com')));
  assert.ok(findMenuRow(h, '7d 80% · 1h ago'), 'each account carries its limit label');

  click(h, findMenuRow(h, 'workwork@example.com'));
  assert.deepEqual(
    plain(h.posted.find((m) => m.type === 'setSessionCodexAccount')),
    { type: 'setSessionCodexAccount', configDir: '/home/u/.codex-accounts/work' },
  );
  h.send({ type: 'chatCodexAccount', account: 'work', accountDir: '/home/u/.codex-accounts/work' });
  openModelMenu(h);
  assert.ok(ticked(h).some((t) => t.includes('workwork@example.com')));

  click(h, findMenuRow(h, 'Every chat on work'));
  assert.deepEqual(
    plain(h.posted.find((m) => m.type === 'setCodexAccount')),
    { type: 'setCodexAccount', configDir: '/home/u/.codex-accounts/work' },
  );

  openModelMenu(h);
  click(h, findMenuRow(h, 'Log in to another ChatGPT account'));
  assert.deepEqual(plain(h.posted.filter((m) => m.type === 'addCodexAccount')), [{ type: 'addCodexAccount' }]);
  assert.ok(!h.posted.some((m) => m.type === 'setSessionGeminiAccount' || m.type === 'addGeminiAccount'));
});

test('Codex accounts: a chat on Codex never ticks its Google account among the ChatGPT ones', () => {
  const h = createHarness('codex-accounts-no-borrow');
  h.send({ type: 'codex', ready: true, installed: true, models: CODEX_MODELS });
  h.send({ type: 'codexAccounts', accounts: CODEX_ACCOUNTS });
  sendInfo(h, { engine: 'codex', geminiAccount: 'work', geminiAccountDir: '/home/u/.gemini-accounts/work' });
  openModelMenu(h);
  assert.ok(menuTitles(h).includes('Account'), 'no per-chat Codex account known: the server-wide list');
  assert.ok(ticked(h).some((t) => t.includes('defaultme@example.com')));
  assert.ok(!ticked(h).some((t) => t.includes('workwork@example.com')));
});

test('Codex reserve: Off, 50%, 70% and Custom for the chat’s account', () => {
  const h = createHarness('codex-reserve');
  h.send({ type: 'codex', ready: true, installed: true, models: CODEX_MODELS });
  h.send({ type: 'codexAccounts', accounts: CODEX_ACCOUNTS });
  sendInfo(h, { engine: 'codex', codexAccount: 'default', codexAccountDir: null });
  openModelMenu(h);
  assert.ok(menuTitles(h).includes('Reserve on default'), menuTitles(h).join(' | '));
  const labels = menuLabels(h);
  for (const choice of ['Off', '50%', '70%', 'Custom…']) assert.ok(labels.includes(choice), labels.join(' | '));
  assert.ok(ticked(h).includes('Off'), ticked(h).join(' | '));
  clickItem(h, '70%');
  assert.deepEqual(
    plain(h.posted.filter((m) => m.type === 'setCodexAccountReserve')),
    [{ type: 'setCodexAccountReserve', configDir: null, percent: 70 }],
  );

  // On "work", whose 30% is none of the fixed choices: Custom says so, and asks the host.
  h.send({ type: 'chatCodexAccount', account: 'work', accountDir: '/home/u/.codex-accounts/work' });
  openModelMenu(h);
  assert.ok(menuTitles(h).includes('Reserve on work'));
  assert.ok(ticked(h).includes('Custom (30%)…'), ticked(h).join(' | '));
  assert.ok(!ticked(h).includes('Off'));
  clickItem(h, 'Custom (30%)…');
  assert.deepEqual(
    plain(h.posted.filter((m) => m.type === 'setCodexAccountReserve').at(-1)),
    { type: 'setCodexAccountReserve', configDir: '/home/u/.codex-accounts/work', custom: true, name: 'work', current: 30 },
  );
});

test('Codex reserve: absent on Claude and Gemini chats', () => {
  const h = createHarness('codex-reserve-elsewhere');
  h.send({ type: 'models', models: MODELS });
  h.send({ type: 'codex', ready: true, installed: true, models: CODEX_MODELS });
  h.send({ type: 'codexAccounts', accounts: CODEX_ACCOUNTS });
  sendInfo(h, { engine: 'claude', model: 'sonnet' });
  openModelMenu(h);
  assert.ok(!menuTitles(h).some((t) => t.startsWith('Reserve')), menuTitles(h).join(' | '));
});

test('out of Claude everywhere: the notice offers to continue on Codex', () => {
  const h = createHarness('codex-fallback');
  h.send(liveEvent({ type: 'status', status: 'error', detail: 'Rate limit reached on every account.', action: 'codex' }));
  const button = h.document.querySelector('.notice-action');
  assert.equal(button?.textContent, 'Continue on Codex');
  click(h, button);
  assert.deepEqual(plain(h.posted.filter((m) => m.type === 'setEngine')), [{ type: 'setEngine', engine: 'codex' }]);
  assert.equal(button.disabled, true);
});

test('an expired Codex login offers to sign in to that Codex account', () => {
  const h = createHarness('codex-signin-notice');
  h.send(liveEvent({ type: 'status', status: 'error', detail: 'The Codex login for "work" has expired.', action: 'codexSignin', account: 'work' }));
  const button = h.document.querySelector('.notice-action');
  assert.equal(button?.textContent, 'Sign in to Codex "work"');
  click(h, button);
  assert.deepEqual(plain(h.posted.filter((m) => m.type === 'addCodexAccount')), [{ type: 'addCodexAccount', account: 'work' }]);
  assert.ok(!h.posted.some((m) => m.type === 'addAccount'), 'a Codex login is not a Claude one');

  const d = createHarness('codex-signin-notice-default');
  d.send(liveEvent({ type: 'status', status: 'error', detail: 'Codex is not signed in.', action: 'codexSignin' }));
  assert.equal(d.document.querySelector('.notice-action')?.textContent, 'Sign in to Codex');
});

test('a chat moving to Codex says so in the thread', () => {
  const h = createHarness('codex-engine-move-notice');
  h.send(liveEvent({ type: 'status', status: 'idle', detail: 'Now on Codex.' }));
  const notes = [...h.document.querySelectorAll('.engine-move')].map((n: DomNode) => n.textContent);
  assert.deepEqual(notes, ['Now on Codex.']);
});

test('empty state: a Codex chat offers the Codex sign-in', () => {
  const h = createHarness('codex-empty');
  sendInfo(h, { engine: 'codex' });
  assert.match(h.document.querySelector('.empty-title').textContent, /Ask Codex/);
  click(h, h.document.querySelector('.empty-action'));
  assert.ok(h.posted.some((m) => m.type === 'addCodexAccount'));
});

test('Codex device-code card: shows the code, copies and opens, and closes once signed in', () => {
  const h = createHarness('codex-login-card');
  h.send({
    type: 'loginPrompt',
    engine: 'codex',
    loginId: 'cx-1',
    name: 'work',
    url: 'https://auth.openai.com/codex/device',
    userCode: 'ABCD-1234',
  });
  assert.match(h.document.querySelector('.login-title').textContent, /Codex "work"/);
  assert.equal(h.document.querySelector('.login-code').textContent, 'ABCD-1234');
  assert.equal(h.document.querySelector('.login-input'), null, 'a device code has nothing to paste back');
  const button = (label: string) =>
    [...h.document.querySelectorAll('.login-card button')].find((b: DomNode) => b.textContent === label) as DomNode;
  click(h, button('Copy code'));
  click(h, button('Copy link'));
  click(h, button('Open page'));
  assert.deepEqual(plain(h.posted.filter((m) => m.type === 'copyText' || m.type === 'openExternal')), [
    { type: 'copyText', text: 'ABCD-1234' },
    { type: 'copyText', text: 'https://auth.openai.com/codex/device' },
    { type: 'openExternal', url: 'https://auth.openai.com/codex/device' },
  ]);

  // A push where the account is still signed out leaves the card waiting.
  h.send({ type: 'codexAccounts', accounts: [{ name: 'work', configDir: '/c/work', active: false, signedIn: false }] });
  assert.ok(h.document.querySelector('.login-code'), 'closed before the sign-in finished');
  // The push that shows it signed in is the answer.
  h.send({ type: 'codexAccounts', accounts: [{ name: 'work', configDir: '/c/work', active: true, signedIn: true, email: 'work@example.com' }] });
  assert.equal(h.document.querySelector('.login-code'), null);
  assert.match(h.document.querySelector('.login-card').textContent, /Signed in to Codex as work@example.com/);
});

test('Codex device-code card: cancelling tells the host which engine to stop', () => {
  const h = createHarness('codex-login-cancel');
  h.send({ type: 'loginPrompt', engine: 'codex', loginId: 'cx-2', name: 'default', url: 'https://auth.openai.com/codex/device', userCode: 'WXYZ-9876' });
  const cancel = [...h.document.querySelectorAll('.login-card button')].find((b: DomNode) => b.textContent === 'Cancel') as DomNode;
  click(h, cancel);
  assert.deepEqual(plain(h.posted.find((m) => m.type === 'loginCancel')), { type: 'loginCancel', loginId: 'cx-2', engine: 'codex' });
  assert.equal(h.document.querySelector('.login-card'), null);
});

// ---------------------------------------------------------------------------
// /mcp: the chat's MCP servers, in a sheet instead of Claude Code's one line
// ---------------------------------------------------------------------------

const MCP_PANEL = {
  engine: 'claude',
  servers: [
    { name: 'files', status: 'connected', scope: 'user', transport: 'stdio', target: 'files-mcp', tools: 3, canSignIn: false, canSignOut: false, canReconnect: true, canToggle: true },
    { name: 'acme-docs', status: 'needs-auth', scope: 'user', transport: 'http', target: 'https://mcp.example.com/acme', canSignIn: true, canSignOut: false, canReconnect: true, canToggle: true },
    { name: 'claude.ai Linear', status: 'needs-auth', scope: 'claudeai', transport: 'claudeai-proxy', canSignIn: false, canSignOut: false, canReconnect: false, canToggle: true, note: 'Sign in to it on claude.ai, under Settings › Connectors.' },
    { name: 'claude.ai Notes', status: 'connected', scope: 'claudeai', transport: 'claudeai-proxy', tools: 4, canSignIn: false, canSignOut: false, canReconnect: true, canToggle: true },
    { name: 'broken', status: 'failed', scope: 'project', transport: 'stdio', error: 'ENOENT: no such file or directory', canSignIn: false, canSignOut: false, canReconnect: true, canToggle: true },
    { name: 'old', status: 'disabled', scope: 'local', transport: 'stdio', canSignIn: false, canSignOut: false, canReconnect: false, canToggle: true },
  ],
};

/** The newest message to the host, as plain data: it was made in the page's realm. */
function lastPosted(h: Harness): unknown {
  return JSON.parse(JSON.stringify(h.posted[h.posted.length - 1]));
}

function typeAndSend(h: Harness, text: string): void {
  const box = h.document.getElementById('input');
  box.value = text;
  h.document.getElementById('send').click();
}

function mcpRow(h: Harness, name: string): DomNode {
  return h.document.querySelector(`.mcp-row[data-server="${name}"]`);
}

function buttons(row: DomNode): string[] {
  return [...row.querySelectorAll('.mcp-actions button')].map((b: DomNode) => b.textContent);
}

test('/mcp opens the MCP sheet and is never sent to Claude Code', () => {
  const h = createHarness('mcp-open');
  typeAndSend(h, ' /mcp ');
  assert.equal(h.posted.filter((m) => m.type === 'send').length, 0, 'nothing went to the chat');
  assert.deepEqual(lastPosted(h), { type: 'mcp', action: 'list' });
  assert.ok(h.document.querySelector('.mcp-sheet'), 'the sheet is open');
  assert.equal(h.document.getElementById('input').value, '', 'the composer is cleared');
  typeAndSend(h, '/mcpx is not it');
  assert.equal(h.posted.filter((m) => m.type === 'send').length, 1);
});

test('MCP sheet: servers grouped by what needs attention, actions as the daemon allows', () => {
  const h = createHarness('mcp-render');
  typeAndSend(h, '/mcp');
  h.send({ type: 'mcpPanel', action: 'list', panel: MCP_PANEL });
  const groups = [...h.document.querySelectorAll('.mcp-group')].map((g: DomNode) => g.textContent);
  assert.deepEqual(groups, ['Needs sign-in · 1', 'Failed · 1', 'Connected · 2', 'Disabled · 1']);
  const order = [...h.document.querySelectorAll('.mcp-row')].map((r: DomNode) => r.dataset.server);
  assert.deepEqual(order, ['acme-docs', 'broken', 'files', 'claude.ai Notes', 'old']);
  assert.equal(h.document.querySelector('.mcp-summary').textContent, '1 needs sign-in · 1 failed · 2 connected · 1 disabled · 1 claude.ai not signed in');
  assert.deepEqual(buttons(mcpRow(h, 'acme-docs')), ['Sign in', 'Disable']);
  assert.equal(mcpRow(h, 'broken').querySelector('.mcp-err').textContent, 'ENOENT: no such file or directory');
  assert.deepEqual(buttons(mcpRow(h, 'broken')), ['Reconnect', 'Disable']);
  assert.deepEqual(buttons(mcpRow(h, 'old')), ['Enable']);
  assert.match(mcpRow(h, 'files').querySelector('.mcp-status').textContent, /Connected · 3 tools/);
});

test('MCP sheet: unsigned claude.ai connectors fold into one closed group at the end', () => {
  const h = createHarness('mcp-fold');
  typeAndSend(h, '/mcp');
  const many = ['Gmail', 'Asana', 'Box', 'Canva'].map((n) => ({
    name: `claude.ai ${n}`, status: 'needs-auth', scope: 'claudeai', transport: 'claudeai-proxy',
    canSignIn: false, canSignOut: false, canReconnect: false, canToggle: true, note: 'Sign in to it on claude.ai, under Settings › Connectors.',
  }));
  h.send({ type: 'mcpPanel', action: 'list', panel: { ...MCP_PANEL, servers: [...MCP_PANEL.servers, ...many] } });
  const list = h.document.querySelector('.mcp-list');
  const fold = list.querySelector('.mcp-fold');
  assert.equal(fold.textContent, 'claude.ai connectors, not signed in · 5');
  assert.equal(list.lastElementChild, fold, 'last in the list, after Disabled');
  assert.equal(fold.getAttribute('aria-expanded'), 'false');
  assert.equal(mcpRow(h, 'claude.ai Gmail'), null, 'closed: no rows');
  assert.equal(h.document.querySelector('.mcp-summary').textContent, '1 needs sign-in · 1 failed · 2 connected · 1 disabled · 5 claude.ai not signed in');

  fold.click();
  const open = h.document.querySelector('.mcp-fold');
  assert.equal(open.getAttribute('aria-expanded'), 'true');
  assert.equal(h.document.querySelectorAll('.mcp-fold-note').length, 1, 'the note once, under the heading');
  assert.match(h.document.querySelector('.mcp-fold-note').textContent, /on claude\.ai, under Settings › Connectors/);
  const rows = [...h.document.querySelectorAll('.mcp-compact')];
  assert.deepEqual(rows.map((r: DomNode) => r.querySelector('.mcp-name').textContent), ['Asana', 'Box', 'Canva', 'Gmail', 'Linear']);
  assert.equal(h.document.querySelectorAll('.mcp-compact .mcp-row-note').length, 0, 'no note repeated per row');
  for (const row of rows) assert.deepEqual(buttons(row), ['Disable']);
  mcpRow(h, 'claude.ai Gmail').querySelector('.mcp-actions button').click();
  assert.deepEqual(lastPosted(h), { type: 'mcp', action: 'disable', server: 'claude.ai Gmail' });

  h.document.querySelector('.mcp-close').click();
  typeAndSend(h, '/mcp');
  h.send({ type: 'mcpPanel', action: 'list', panel: { ...MCP_PANEL, servers: [...MCP_PANEL.servers, ...many] } });
  assert.equal(h.document.querySelector('.mcp-fold').getAttribute('aria-expanded'), 'false', 'folded again on the next open');
});

test('MCP sheet: sign in opens the page, takes the pasted address, and closes the step once connected', () => {
  const h = createHarness('mcp-signin');
  typeAndSend(h, '/mcp');
  h.send({ type: 'mcpPanel', action: 'list', panel: MCP_PANEL });
  mcpRow(h, 'acme-docs').querySelector('.mcp-actions button').click();
  assert.deepEqual(lastPosted(h), { type: 'mcp', action: 'signIn', server: 'acme-docs' });
  h.send({ type: 'mcpSignIn', server: 'acme-docs', authUrl: 'https://auth.example.com/authorize?x=1', redirectUri: 'http://localhost:52461/callback', callbackPort: 52461 });
  const input = mcpRow(h, 'acme-docs').querySelector('.mcp-paste-input');
  assert.ok(input, 'the paste step is shown under its server');
  assert.ok(!buttons(mcpRow(h, 'acme-docs')).includes('Sign in'), 'no second sign-in while one waits');
  input.value = 'http://localhost:52461/callback?code=abc&state=s';
  mcpRow(h, 'acme-docs').querySelector('.mcp-paste-row button').click();
  assert.deepEqual(lastPosted(h), {
    type: 'mcp',
    action: 'callback',
    server: 'acme-docs',
    callbackUrl: 'http://localhost:52461/callback?code=abc&state=s',
  });
  // A refused address keeps the step open with the daemon's reason.
  h.send({ type: 'mcpError', action: 'callback', server: 'acme-docs', error: 'Callback URL not accepted: OAuth state mismatch' });
  assert.match(mcpRow(h, 'acme-docs').querySelector('.mcp-paste-status').textContent, /state mismatch/);
  const connected = { ...MCP_PANEL, servers: MCP_PANEL.servers.map((s) => (s.name === 'acme-docs' ? { ...s, status: 'connected', canSignOut: true } : s)) };
  h.send({ type: 'mcpPanel', action: 'callback', server: 'acme-docs', panel: connected });
  assert.equal(h.document.querySelector('.mcp-paste'), null, 'done: the step is gone');
  assert.deepEqual(buttons(mcpRow(h, 'acme-docs')), ['Reconnect', 'Disable', 'Sign out']);
});

test('MCP sheet: a failed action is said on its row, with the list as it now is', () => {
  const h = createHarness('mcp-error');
  typeAndSend(h, '/mcp');
  h.send({ type: 'mcpPanel', action: 'list', panel: MCP_PANEL });
  mcpRow(h, 'broken').querySelectorAll('.mcp-actions button')[0].click();
  assert.equal(mcpRow(h, 'broken').querySelector('.mcp-actions button').textContent, 'Reconnecting…');
  h.send({ type: 'mcpPanel', action: 'reconnect', server: 'broken', panel: { ...MCP_PANEL, error: 'spawn failed: permission denied' } });
  const errs = [...mcpRow(h, 'broken').querySelectorAll('.mcp-err')].map((e: DomNode) => e.textContent);
  assert.deepEqual(errs, ['ENOENT: no such file or directory', 'spawn failed: permission denied']);
  h.send({ type: 'mcpError', action: 'list', server: '', error: 'The Claude Persist daemon running here is too old for /mcp.' });
  assert.match(h.document.querySelector('.mcp-error').textContent, /too old/);
  h.document.querySelector('.mcp-close').click();
  assert.equal(h.document.querySelector('.mcp-sheet'), null);
});
