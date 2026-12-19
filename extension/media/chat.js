// Webview client for a single Claude Persist session, styled after the
// official Claude Code extension. Markdown via marked + DOMPurify (vendored),
// collapsible tool cards with IN/OUT, inline diffs for Edit/Write, clickable
// file paths, todo checklists, attachments, permission cards, and a context
// ring that compacts the conversation on click.
(function () {
  const vscode = acquireVsCodeApi();

  /** What a chat can run on, and how each is named on screen. */
  const ENGINE_NAMES = { claude: 'Claude', gemini: 'Gemini', codex: 'Codex' };
  /** The engines past Claude, in the order the engine menu lists them. */
  const OTHER_ENGINES = ['gemini', 'codex'];
  /** The message that starts a sign-in to each engine. */
  const ADD_ACCOUNT_MESSAGE = { claude: 'addAccount', gemini: 'addGeminiAccount', codex: 'addCodexAccount' };
  /** An engine name from the server; anything unknown (or absent, from an older one) is Claude. */
  function normEngine(value) {
    return value === 'gemini' || value === 'codex' ? value : 'claude';
  }
  const sessionId = document.body.dataset.sessionId;
  vscode.setState({ sessionId });

  // Surface webview crashes as a VS Code notification instead of a silently
  // blank panel (see the duplicated-declaration incident, v0.5.1).
  window.addEventListener('error', (e) => {
    vscode.postMessage({ type: 'clientError', message: `${e.message} (${e.filename}:${e.lineno})` });
  });

  const messagesEl = document.getElementById('messages');
  const threadEl = document.getElementById('thread');
  const inputEl = document.getElementById('input');

  /**
   * The composer is an editable div rather than a <textarea>, so the keyboard
   * can hand it pictures.
   *
   * Gboard puts screenshots and copied images in its clipboard strip, and tapping
   * one inserts it through Android's rich-content API -- but only into a field
   * that says it accepts images. Firefox says so only for contenteditable
   * ("contenteditable allows image insertion", GeckoEditable.java); a textarea
   * gets the type hint "textarea" and Gboard answers "Firefox does not support
   * image pasting here". Chrome draws the same line.
   *
   * And it has to be a *rich* editor, not plaintext-only. Release Firefox fires
   * the paste event for a keyboard image with an empty clipboardData -- "we don't
   * currently implement a way to put that in the data transfer yet"
   * (EditorBase.cpp, fixed only on trunk) -- and the image exists solely in what
   * the editor inserts afterwards: <img src="data:image/png;base64,...">
   * (HTMLEditorDataTransfer.cpp, ImgFromData). A plaintext-only editor throws
   * it away; that was the "no toast, and still no picture" of the first try.
   * So pictures that land in the box are lifted out and uploaded (below), and
   * text pastes are flattened by hand so formatting still never gets in.
   *
   * Everything else in this file reads and writes `.value` as if it were still a
   * textarea, so the div is given one.
   */
  if (inputEl.tagName !== 'TEXTAREA') {
    inputEl.contentEditable = 'true';
    Object.defineProperty(inputEl, 'value', {
      configurable: true,
      get() {
        const raw = typeof inputEl.innerText === 'string' ? inputEl.innerText : inputEl.textContent || '';
        // An editor leaves a <br> behind in an emptied or newly broken line; that
        // trailing newline is the editor's, not a line anyone typed.
        return raw.replace(/\n$/, '');
      },
      set(text) {
        inputEl.textContent = String(text ?? '');
      },
    });
    inputEl.addEventListener('input', (e) => {
      liftPictures();
      if (e.inputType === 'insertFromPaste' || e.inputType === 'insertFromDrop') flattenPaste();
      // Emptied by hand, an editor keeps a stray <br>, which hides the placeholder.
      if (inputEl.value === '' && inputEl.firstChild && !inputEl.querySelector('img')) {
        inputEl.textContent = '';
      }
    });
  }

  /**
   * Whatever a paste brought in, as plain text.
   *
   * The editor is rich so that the keyboard's picture can land, which means a
   * paste of copied web text arrives with its bold, links and colours. The
   * composer is plain text, so once the editor has inserted it the markup goes
   * and the words stay. Pictures are lifted out first, by liftPictures.
   */
  function flattenPaste() {
    if (!inputEl.querySelector('*:not(br)')) return;
    inputEl.textContent = inputEl.value;
    const selection = window.getSelection && window.getSelection();
    if (selection) {
      selection.selectAllChildren(inputEl);
      selection.collapseToEnd();
    }
  }

  /** A data: URL as a File, without fetch (the panel's CSP forbids fetching data:). */
  function fileFromDataUrl(url, index) {
    const m = /^data:([^;,]+)(;base64)?,(.*)$/s.exec(url);
    if (!m) return null;
    const type = m[1];
    const raw = m[2] ? atob(m[3]) : decodeURIComponent(m[3]);
    const bytes = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
    const ext = (type.split('/')[1] || 'png').replace('jpeg', 'jpg').replace(/[^a-z0-9]/gi, '');
    return new File([bytes], `keyboard-${Date.now()}-${index}.${ext}`, { type });
  }

  /**
   * Turn any picture the editor inserted into an upload, and take it back out.
   *
   * The composer is plain text to everything downstream; a picture in it is an
   * attachment that arrived by the only road release Firefox offers for one.
   */
  function liftPictures() {
    const images = [...inputEl.querySelectorAll('img')];
    if (!images.length) return;
    const files = images
      .map((img, i) => fileFromDataUrl(img.getAttribute('src') || '', i))
      .filter(Boolean);
    for (const img of images) img.remove();
    if (files.length) sendFiles(files);
  }
  /** Put text at the caret, as typing would, keeping it on the undo stack. */
  function insertAtCaret(text) {
    inputEl.focus();
    try {
      if (document.execCommand('insertText', false, text)) return;
    } catch {
      // not implemented here; fall through
    }
    inputEl.value = inputEl.value + text;
    inputEl.dispatchEvent(new Event('input'));
  }
  const sendBtn = document.getElementById('send');
  const permToggle = document.getElementById('perm-toggle');
  const agentsChip = document.getElementById('agents-chip');
  const agentsCount = document.getElementById('agents-count');
  const attachBtn = document.getElementById('attach');
  const chipsEl = document.getElementById('chips');
  const ringBtn = document.getElementById('context-ring');
  const modelPill = document.getElementById('model-pill');
  const modelPillLabel = document.getElementById('model-pill-label');
  const promptBar = document.getElementById('prompt-bar');
  const composerEl = document.getElementById('composer');
  const composerRow = document.getElementById('composer-row');
  const branchChip = document.getElementById('branch-chip');

  const RING_CIRCUMFERENCE = 47.1;
  let contextWindow = 1000000; // default 1M; overwritten by the SDK's reported window

  let streamingEl = null;
  let bypass = false;
  const toolCards = new Map(); // toolUseId -> { body, dot }

  // ---------- helpers -------------------------------------------------------

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function scrollToBottom() {
    messagesEl.scrollTop = messagesEl.scrollHeight;
  }

  // "Pinned" scrolling: while the user is at (or near) the bottom, keep them
  // there through input growth, viewport resizes (mobile keyboard!), and new
  // content. If they scrolled up to read, leave them alone.
  let pinned = true;
  function isNearBottom() {
    return messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight < 40;
  }
  messagesEl.addEventListener('scroll', () => {
    pinned = isNearBottom();
  });
  window.addEventListener('resize', () => {
    if (pinned) scrollToBottom();
  });

  /** The height actually visible to the user; the full frame when unknown. */
  let visibleHeight = () => window.innerHeight;

  // Keep the panel inside whatever the on-screen keyboard leaves visible.
  //
  // A keyboard does one of two things depending on the host. It shrinks the
  // layout viewport, and this frame simply gets a smaller innerHeight; or --
  // Android Chrome's default -- it is drawn *over* the page, the layout
  // viewport never changes, and only the visual viewport shrinks.
  //
  // The second case used to be somebody else's problem: a line in code-server's
  // own workbench.html asks for the first behaviour, and this file said so and
  // left it there. That is a patch to another product's HTML, undone by every
  // upgrade of it, and no extension should need one to put its own composer
  // above the keyboard.
  //
  // It does not need one. visualViewport describes the visible band *in this
  // frame's coordinates*: offsetTop is where that band starts relative to our
  // layout viewport, height is how tall it is. So the last row of pixels anyone
  // can see is offsetTop + height, whatever is covering the rest and whichever
  // viewport moved -- and that is simply where the document should end.
  //
  // Measuring the band beats measuring the furniture. The previous version
  // worked out the browser chrome above us and subtracted it, which assumed
  // chrome is above: Chrome on Android now puts its address bar at the *bottom*
  // by default, below the page and above the keyboard, and the subtraction then
  // corrects in the wrong direction. offsetTop reports whatever the layout
  // actually is, including that, without anything having to know about it.
  if (window.visualViewport) {
    const vv = window.visualViewport;
    /** Never shrink to nothing if a measurement goes wrong. */
    const MIN_BODY_HEIGHT = 200;

    /**
     * The strip of this frame anybody can actually see, in its own coordinates.
     *
     * Both edges, because the band has two and a keyboard is only ever one of
     * them. offsetTop is negative when the band starts above this frame -- the
     * ordinary case, with browser and editor chrome stacked overhead, and then
     * our own first row is visible. It is *positive* when something covers the
     * top of the frame itself, and then the rows above it are not: the title
     * bar sits at row zero, so fixing only the bottom edge left it hidden under
     * whatever was covering it.
     */
    const visibleBand = () => {
      const top = Math.max(0, vv.offsetTop);
      // Never past the frame we were given: on a host that shrinks the layout
      // viewport, innerHeight is already the answer and the band runs past it.
      const bottom = Math.min(window.innerHeight, vv.offsetTop + vv.height);
      // A wrong measurement must leave something usable rather than a sliver.
      return { top, bottom: Math.max(top + MIN_BODY_HEIGHT, bottom) };
    };

    const fitViewport = () => {
      const { top, bottom } = visibleBand();
      // border-box, so height is the outer edge and the padding pushes the
      // content down off whatever is covering the top.
      document.body.style.paddingTop = `${top}px`;
      document.body.style.height = `${bottom}px`;
      if (pinned) scrollToBottom();
    };

    vv.addEventListener('resize', fitViewport);
    // The band moves without resizing when the page is scrolled under a
    // keyboard that is already open.
    vv.addEventListener('scroll', fitViewport);
    // A keyboard that shrinks the layout viewport arrives here instead.
    window.addEventListener('resize', fitViewport);
    fitViewport();

    // What the composer has to fit inside: the band, not the frame.
    visibleHeight = () => visibleBand().bottom;
  }

  // When the field gains focus (keyboard opening), force the composer into
  // view. The webview is an iframe inside code-server's page, so we rely on
  // scrollIntoView propagating to the top-level viewport — and mobile keyboard
  // animations settle late, so repeat until they do.
  function revealComposer() {
    for (const delay of [50, 250, 600, 1100]) {
      setTimeout(() => {
        if (document.activeElement !== inputEl) return;
        if (pinned) scrollToBottom();
        document.getElementById('composer').scrollIntoView({ block: 'end' });
      }, delay);
    }
  }
  inputEl.addEventListener('focus', revealComposer);
  inputEl.addEventListener('input', () => {
    // Keep the composer revealed while typing grows the box.
    if (document.activeElement === inputEl) {
      document.getElementById('composer').scrollIntoView({ block: 'end' });
    }
  });

  // Sticky bar naming the exchange you are currently looking at.
  //
  // It used to track only the newest prompt: scrolling up past it left the bar
  // showing a question two hours of transcript below, which is worse than
  // nothing. It is a section header now — whichever prompt started the content
  // at the top of the viewport — so scrolling back through the conversation
  // walks the bar back through the prompts with it.
  //
  // Tapping it opens the list of every prompt in the loaded history, to jump
  // straight to one.
  const PROMPT_BAR_MAX = 160;
  const PROMPT_MENU_MAX = 90;

  /** The .user-msg boxes in document order; rebuilt lazily after renders. */
  let promptEls = [];
  let promptsStale = true;
  /** The prompt the bar is currently naming, and the target of a jump. */
  let activePromptEl = null;

  const promptMenu = el('div', 'attach-menu prompt-menu');
  promptMenu.hidden = true;
  document.body.appendChild(promptMenu);

  function markPromptsStale() {
    promptsStale = true;
  }

  function prompts() {
    if (promptsStale) {
      // Read from the DOM rather than keeping a parallel list: "load earlier"
      // prepends, and a list that disagreed with document order would send
      // jumps to the wrong message.
      promptEls = Array.from(threadEl.querySelectorAll('.user-msg'));
      promptsStale = false;
    }
    return promptEls;
  }

  function promptText(box) {
    return (box && box.dataset && box.dataset.prompt) || '';
  }

  function clip(text, max) {
    return text.length > max ? `${text.slice(0, max)}…` : text;
  }

  /**
   * The last prompt whose top has scrolled above the top of the viewport —
   * i.e. the one that opened whatever you are reading. While a prompt is still
   * on screen the bar names the exchange before it, which is what a sticky
   * header does; nothing above the first loaded prompt means no bar at all.
   */
  function updatePromptBar() {
    const list = prompts();
    const top = messagesEl.getBoundingClientRect().top;
    let active = null;
    for (const box of list) {
      if (box.getBoundingClientRect().top < top + 1) active = box;
      else break;
    }
    activePromptEl = active;
    if (!active) {
      promptBar.hidden = true;
      promptMenu.hidden = true;
      return;
    }
    promptBar.textContent = clip(promptText(active), PROMPT_BAR_MAX);
    promptBar.hidden = false;
  }

  // Scroll fires far more often than the bar can meaningfully change; one
  // recomputation per frame is enough and keeps the reads off the scroll path.
  let promptBarQueued = false;
  function schedulePromptBar() {
    if (promptBarQueued) return;
    promptBarQueued = true;
    requestAnimationFrame(() => {
      promptBarQueued = false;
      updatePromptBar();
    });
  }
  messagesEl.addEventListener('scroll', schedulePromptBar);

  function jumpToPrompt(box) {
    promptMenu.hidden = true;
    pinned = false;
    box.scrollIntoView({ block: 'start', behavior: 'smooth' });
    schedulePromptBar();
  }

  /** Newest first: a jump backwards is nearly always a recent one. */
  function renderPromptMenu() {
    const list = prompts();
    promptMenu.replaceChildren();
    if (!list.length) {
      promptMenu.appendChild(el('div', 'menu-title', 'No messages yet'));
      return;
    }
    promptMenu.appendChild(
      el('div', 'menu-title', `${list.length} message${list.length === 1 ? '' : 's'}`),
    );
    for (let i = list.length - 1; i >= 0; i--) {
      const box = list[i];
      const text = promptText(box);
      const item = el('button', 'menu-item prompt-item');
      item.appendChild(el('span', 'menu-check', box === activePromptEl ? '✓' : ''));
      const label = el('span', 'prompt-label', clip(text, PROMPT_MENU_MAX));
      label.title = text; // the full text when it ellipsizes
      item.appendChild(label);
      item.addEventListener('click', (e) => {
        e.stopPropagation();
        jumpToPrompt(box);
      });
      promptMenu.appendChild(item);
    }
  }

  promptBar.addEventListener('click', (e) => {
    e.stopPropagation();
    if (!promptMenu.hidden) {
      promptMenu.hidden = true;
      return;
    }
    renderPromptMenu();
    // Anchored under the bar, whose height depends on the font and the theme.
    promptMenu.style.top = `${promptBar.getBoundingClientRect().bottom}px`;
    promptMenu.hidden = false;
  });

  /**
   * Voice/AI keyboards on mobile sometimes insert literal "\n" sequences
   * instead of newlines. Unescape for display ONLY when the message looks
   * dictated (no real newlines, several literal \n) — a message genuinely
   * discussing "\n" (this is a coding tool) stays untouched, and the stored
   * text is never modified.
   */
  function displayUserText(text) {
    const t = String(text ?? '');
    if (!t.includes('\n') && (t.match(/\\n/g) || []).length >= 2) {
      return t.replace(/\\n/g, '\n');
    }
    return t;
  }

  function pretty(value, max) {
    let text;
    if (typeof value === 'string') text = value;
    else {
      try { text = JSON.stringify(value, null, 2); } catch { text = String(value); }
    }
    if (max && text.length > max) text = text.slice(0, max) + '\n… [truncated]';
    return text;
  }

  /**
   * path -> webview URI for previewable images, sent by the host alongside any
   * message that mentions one. Only paths that exist and sit under a permitted
   * resource root appear here, so presence in this map means "safe to render".
   */
  const imageUris = new Map();
  /** path -> { name, size } for files the host will hand to the browser. */
  const downloadable = new Map();
  function absorbImageUris(msg) {
    if (!msg) return;
    if (msg.imageUris) {
      for (const [p, uri] of Object.entries(msg.imageUris)) imageUris.set(p, uri);
    }
    if (msg.downloads) {
      for (const [p, info] of Object.entries(msg.downloads)) downloadable.set(p, info);
    }
  }

  /** "2.4 MB" — one decimal is as much as anyone reads off a file size. */
  function fileSize(bytes) {
    if (!Number.isFinite(bytes)) return '';
    const units = ['B', 'KB', 'MB', 'GB'];
    let n = bytes;
    let i = 0;
    while (n >= 1024 && i < units.length - 1) {
      n /= 1024;
      i += 1;
    }
    return `${i === 0 ? n : n.toFixed(1)} ${units[i]}`;
  }

  /**
   * A file to take away, with the button that takes it.
   *
   * The panel cannot download anything itself -- its iframe is sandboxed
   * without allow-downloads, so an <a download> here does nothing whatsoever,
   * silently. The host serves the bytes and sends the browser to them; all this
   * does is ask, and say how it went.
   */
  function downloadChip(pathText) {
    const info = downloadable.get(pathText);
    if (!info) return null;
    const chip = el('span', 'dl-chip');
    chip.appendChild(el('span', 'dl-name', info.name));
    const size = fileSize(info.size);
    if (size) chip.appendChild(el('span', 'dl-size', size));
    const button = el('button', 'dl-go', '⤓');
    button.title = `Download ${info.name}`;
    const say = (text, failed) => {
      let note = chip.querySelector('.dl-note');
      if (!note) {
        note = el('span', 'dl-note');
        chip.appendChild(note);
      }
      note.textContent = text;
      note.classList.toggle('failed', Boolean(failed));
    };
    button.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      button.disabled = true;
      say('sending…');
      pendingDownloads.set(pathText, { button, say });
      vscode.postMessage({ type: 'download', path: pathText });
    });
    chip.appendChild(button);
    return chip;
  }

  /** Taps waiting on the host to say whether the browser got it. */
  const pendingDownloads = new Map();
  function settleDownload(msg) {
    const waiting = pendingDownloads.get(msg.path);
    if (!waiting) return;
    pendingDownloads.delete(msg.path);
    waiting.button.disabled = false;
    // "Check your browser" rather than "done": the file lands in the browser's
    // downloads, which on a phone is somewhere this panel cannot see or say.
    waiting.say(msg.ok ? 'sent to your browser' : msg.detail || 'could not send it', !msg.ok);
  }

  /**
   * Full-size overlay. Click anywhere (or Escape) to dismiss; swipe or arrow
   * between the pictures in the transcript.
   *
   * The pictures are read out of the thread at opening time rather than kept in
   * a list, because the thread is the list -- replay rebuilds it, a preview can
   * fall back to a link, and any register kept alongside would drift out of
   * step with what is actually on screen.
   */
  function openLightbox(uri, caption, video = false, origin = null) {
    const overlay = el('div', 'lightbox');
    // A video opens playing with its controls: getting here was the click that
    // asked for it, so making you press play twice would be silly.
    const media = el(video ? 'video' : 'img');
    media.src = uri;
    if (video) {
      media.controls = true;
      media.autoplay = true;
      media.playsInline = true;
      // Clicking the player must not close the overlay behind it.
      media.addEventListener('click', (e) => e.stopPropagation());
    } else {
      media.alt = caption || '';
    }
    overlay.appendChild(media);
    const captionEl = el('div', 'lightbox-caption', caption || '');
    if (caption) overlay.appendChild(captionEl);
    // A clip is not part of the run: it has its own controls to swipe over, and
    // stepping off a playing video onto a screenshot is nobody's intent.
    const gallery = video || !origin
      ? []
      : Array.from(document.querySelectorAll('#thread .img-thumb img'));
    let at = gallery.indexOf(origin);
    /** dir is +1 for the next picture down the transcript, -1 for the one above. */
    const step = (dir) => {
      const next = at + dir;
      // Stopping at the ends rather than wrapping: the transcript has an order,
      // and looping it would lose you your place in it.
      if (at < 0 || next < 0 || next >= gallery.length) return;
      at = next;
      const picture = gallery[at];
      // The attribute, not the property: the property comes back resolved
      // against the document, and a blob: or vscode-resource: URL is worth
      // carrying across exactly as the thumbnail had it.
      media.src = picture.getAttribute('src') || picture.src;
      media.alt = picture.alt || '';
      captionEl.textContent = picture.alt || '';
      zoom.reset();
    };
    const close = () => {
      overlay.remove();
      document.removeEventListener('keydown', onKey);
    };
    const onKey = (e) => {
      if (e.key === 'Escape') close();
      else if (e.key === 'ArrowLeft') step(-1);
      else if (e.key === 'ArrowRight') step(1);
    };
    overlay.addEventListener('click', close);
    document.addEventListener('keydown', onKey);
    // Swiping left pulls the next picture in from the right, the direction the
    // transcript runs.
    const zoom = video ? null : enablePinchZoom(overlay, media, close, (dir) => step(dir));
    document.body.appendChild(overlay);
  }

  /**
   * Pinch to zoom, drag to pan, double-tap to toggle.
   *
   * The page cannot do this itself: the webview's viewport disables user
   * scaling, and a picture opened full-screen on a phone is the one place you
   * actually want to get closer to it.
   *
   * Everything is a transform, so it stays on the compositor and does not
   * re-layout the overlay while a finger is moving.
   */
  function enablePinchZoom(overlay, media, close, onSwipe) {
    const MAX_SCALE = 6;
    /** How far a finger must travel across before it counts as a swipe. */
    const SWIPE_PX = 50;
    /**
     * How far before the gesture is claimed from the browser.
     *
     * Lower than SWIPE_PX, and for a different job: the swipe is decided when
     * the finger lifts, but the browser decides whether it is scrolling long
     * before that. Wait until 50px to say "mine" and the transcript has already
     * begun moving behind the picture.
     */
    const CLAIM_PX = 10;
    let scale = 1;
    let x = 0;
    let y = 0;
    /** Gesture state: finger distance and midpoint when the pinch began. */
    let start = null;
    /** One finger travelling while the picture sits at rest: a page turn. */
    let swipe = null;
    /** A swipe ends in a click the overlay would read as "close". */
    let swallowClick = false;
    let lastTap = 0;

    const apply = (animate) => {
      media.style.transition = animate ? 'transform 180ms ease-out' : 'none';
      media.style.transform = `translate(${x}px, ${y}px) scale(${scale})`;
      // Zoomed in, the picture owns the gesture; at rest, a tap still closes.
      overlay.classList.toggle('zoomed', scale > 1.01);
    };

    const distance = (t) => Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY);
    const midpoint = (t) => ({
      x: (t[0].clientX + t[1].clientX) / 2,
      y: (t[0].clientY + t[1].clientY) / 2,
    });

    media.addEventListener('touchstart', (e) => {
      if (e.touches.length === 2) {
        const t = [e.touches[0], e.touches[1]];
        // Where the box sits with no transform on it. It is scaled about its
        // own centre, so that centre only ever moves by the translation, and
        // subtracting the translation back off recovers it.
        const r = media.getBoundingClientRect();
        const c = { x: r.left + r.width / 2 - x, y: r.top + r.height / 2 - y };
        start = { d: distance(t), m: midpoint(t), scale, x, y, c };
        e.preventDefault();
        return;
      }
      if (e.touches.length !== 1) return;
      if (scale > 1.01) {
        // Panning a zoomed picture, rather than closing it.
        start = { pan: true, x0: e.touches[0].clientX - x, y0: e.touches[0].clientY - y };
        e.preventDefault();
        return;
      }
      // At rest the same drag means the next picture. Left alone otherwise:
      // this must still be able to end as a tap, which closes.
      if (onSwipe) swipe = { x: e.touches[0].clientX, y: e.touches[0].clientY, dx: 0, dy: 0 };
    }, { passive: false });

    media.addEventListener('touchmove', (e) => {
      if (swipe && e.touches.length === 1) {
        // Tracked here rather than read off changedTouches at the end, so the
        // gesture is known from movement alone.
        swipe.dx = e.touches[0].clientX - swipe.x;
        swipe.dy = e.touches[0].clientY - swipe.y;
        // Once it is recognisably sideways it belongs to the picture. Left
        // unclaimed, the browser reads the same drag as a scroll and the
        // transcript slides about behind the overlay while you turn pages.
        if (Math.abs(swipe.dx) > CLAIM_PX && Math.abs(swipe.dx) > Math.abs(swipe.dy)) {
          e.preventDefault();
        }
      }
      if (!start) return;
      if (start.pan && e.touches.length === 1) {
        x = e.touches[0].clientX - start.x0;
        y = e.touches[0].clientY - start.y0;
        apply(false);
        e.preventDefault();
        return;
      }
      if (e.touches.length !== 2) return;
      const t = [e.touches[0], e.touches[1]];
      const next = Math.min(MAX_SCALE, Math.max(1, start.scale * (distance(t) / start.d)));
      // Keep whatever was between the fingers between the fingers. With no
      // transform-origin set the box scales about its own centre c, so a screen
      // position p sits over the box point (p - c - translate) / scale; holding
      // that point still while the scale changes by k gives
      // translate = p1 - c - (p0 - c - t0) * k. Dropping c -- treating the
      // origin as the top-left, which is what this did -- zooms about a point
      // half a picture away, and whatever you aimed at slides out from under
      // your fingers.
      const m = midpoint(t);
      const k = next / start.scale;
      x = m.x - start.c.x - (start.m.x - start.c.x - start.x) * k;
      y = m.y - start.c.y - (start.m.y - start.c.y - start.y) * k;
      scale = next;
      apply(false);
      e.preventDefault();
    }, { passive: false });

    const settle = () => {
      start = null;
      if (scale <= 1.01) {
        // Snap back rather than leaving a picture nudged slightly off centre.
        scale = 1;
        x = 0;
        y = 0;
        apply(true);
      }
    };
    media.addEventListener('touchend', (e) => {
      if (e.touches.length === 0) {
        // A crossways drag turns the page; a mostly-vertical one is a scroll
        // that happened to land here, and a short one is a tap.
        if (swipe && Math.abs(swipe.dx) > SWIPE_PX && Math.abs(swipe.dx) > Math.abs(swipe.dy)) {
          const dir = swipe.dx < 0 ? 1 : -1;
          swipe = null;
          swallowClick = true;
          // Not a tap, so it must not arm the double-tap either.
          lastTap = 0;
          settle();
          onSwipe(dir);
          e.preventDefault();
          return;
        }
        swipe = null;
        const now = Date.now();
        if (now - lastTap < 300) {
          // Double-tap: in if it is at rest, all the way back out if it is not.
          scale = scale > 1.01 ? 1 : 2.5;
          x = 0;
          y = 0;
          apply(true);
          lastTap = 0;
          e.preventDefault();
        } else {
          lastTap = now;
        }
      }
      settle();
    }, { passive: false });
    media.addEventListener('touchcancel', settle);

    overlay.addEventListener('click', (e) => {
      if (!swallowClick) return;
      swallowClick = false;
      e.stopPropagation();
      e.preventDefault();
    }, true);

    // A zoomed picture must not close when you let go mid-pan.
    media.addEventListener('click', (e) => {
      if (scale > 1.01) e.stopPropagation();
      else if (e.detail === 0) close();
    });

    // The next picture arrives at rest: carrying a zoom across would drop you
    // into the middle of something you have not seen whole yet.
    return {
      reset() {
        scale = 1;
        x = 0;
        y = 0;
        apply(false);
      },
    };
  }

  /**
   * A clickable thumbnail, or null when this path has no preview available
   * (not an image, missing, too large, or outside a permitted root).
   */
  /** Files that need a player rather than an <img>. */
  const PLAYABLE = /\.(mp4|webm|mov|m4v)$/i;

  /** Clips already fetched into a blob: URL, keyed by their resource URL. */
  const clipBlobs = new Map();

  /**
   * A source a <video> can actually play.
   *
   * A local file reaches the webview as a vscode-resource URL served by
   * code-server's service worker. It answers a plain fetch with the whole file
   * -- which is why every image preview works -- but it does not serve the
   * ranged, seekable reads a media element opens with, so the element gives up
   * before it has a frame. VS Code's own video editor fails on the same file
   * for the same reason, which is what made it clear the fault sits under us
   * rather than in this code. Fetching the bytes ourselves and playing a blob:
   * sidesteps the transport; the CSP already admits blob: for media.
   *
   * A hosted clip is left alone: it is fetchable by the browser as-is, and
   * buffering it into memory to play it would be worse. What tells the two
   * apart is the key, not the URL -- the host maps a local path to a
   * vscode-resource URL that is itself https, and passes an https clip through
   * unchanged, so a hosted one is exactly the entry whose path IS its URL.
   */
  function playableSrc(pathText, uri) {
    // Returned as a plain string when no copy is needed, so a hosted clip is
    // still sourced in the same tick it is built: a promise here would mean a
    // frame with no src for every preview, to serve only the local ones.
    if (pathText === uri || typeof fetch !== 'function' || !URL.createObjectURL) {
      return uri;
    }
    let pending = clipBlobs.get(uri);
    if (!pending) {
      pending = fetch(uri)
        .then((res) => {
          if (!res.ok) throw new Error(`preview fetch failed: ${res.status}`);
          return res.blob();
        })
        .then((blob) => URL.createObjectURL(blob));
      clipBlobs.set(uri, pending);
    }
    return pending;
  }

  function imageThumb(pathText, label) {
    const uri = imageUris.get(pathText);
    if (!uri) return null;
    const video = PLAYABLE.test(pathText);
    const wrap = el('span', video ? 'img-thumb video-thumb' : 'img-thumb');
    // A video gets a real player rather than a still: it is the whole point of
    // producing one, and a poster frame you cannot press is just a picture.
    const media = el(video ? 'video' : 'img');
    // A file that disappears between send and render shouldn't leave a broken
    // icon; fall back to the plain link. replaceWith on an unparented node is a
    // no-op, so an early failure cannot strand a half-built preview either.
    const fallBackToLink = () => wrap.replaceWith(rawFileLink(pathText, label));
    // What the lightbox should open: the blob once there is one, since the
    // resource URL is exactly what a media element cannot play.
    let openable = uri;
    if (video) {
      // A still frame, not a player: metadata is enough to draw frame one, and
      // nothing autoplays. Pressing it opens the player.
      media.preload = 'metadata';
      media.muted = true;
      media.playsInline = true;
      const src = playableSrc(pathText, uri);
      if (typeof src === 'string') {
        media.src = src;
      } else {
        src.then((blobUrl) => {
          openable = blobUrl;
          media.src = blobUrl;
        }, fallBackToLink);
      }
    } else {
      media.src = uri;
      media.alt = label || pathText;
    }
    media.title = `${pathText} — click to ${video ? 'play' : 'view'}`;
    media.addEventListener('error', fallBackToLink);
    wrap.appendChild(media);
    // The play badge is drawn over the frame so it reads as a video at a glance
    // rather than as a picture that happens to be of a video.
    if (video) wrap.appendChild(el('span', 'play-badge', '▶'));
    wrap.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      openLightbox(openable, label || pathText, video, video ? null : media);
    });
    return wrap;
  }

  function rawFileLink(pathText, display) {
    const link = el('a', 'file-link', display ?? pathText);
    link.href = '#';
    link.title = pathText;
    link.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      vscode.postMessage({ type: 'openFile', path: pathText });
    });
    return link;
  }

  /**
   * A path in the chat: a thumbnail when it is a previewable image, else the
   * usual open-in-editor link. Single entry point so chips, tool results and
   * attachments all behave the same.
   */
  function fileLink(pathText, display) {
    return imageThumb(pathText, display) ?? downloadChip(pathText) ?? rawFileLink(pathText, display);
  }

  // ---------- markdown (marked + DOMPurify, vendored) ------------------------

  let markedConfigured = false;
  /**
   * Turn any linkified image path in a rendered block into a thumbnail.
   *
   * Runs after markdown/DOMPurify so it only ever touches anchors the renderer
   * already produced, and only paths the host vouched for via imageUris.
   */
  /**
   * The block this node sits in, as a direct child of the rendered root, or
   * null when it is loose text with no block of its own.
   */
  function blockAncestor(node, root) {
    let el = node.parentNode;
    while (el && el !== root && el.parentNode && el.parentNode !== root) el = el.parentNode;
    return !el || el === root ? null : el;
  }

  /**
   * Put a preview where it reads, and answer whether it went inline.
   *
   * A path on a line of its own becomes the picture: showing it is the whole
   * point of the message. A path inside a sentence must not, though. An inline
   * frame is up to 320x220, which drags the line box down to its own height and
   * strands the words beside it halfway down a paragraph -- "and once you
   * reload, [FRAME] should show a badge" reads as neither a sentence nor a
   * picture. There the prose keeps a filename link and the preview follows the
   * block it belongs to, where it reads as an illustration of it.
   */
  function placePreview(node, root, hit, thumb) {
    // A download chip is the size of a word, so it reads fine mid-sentence --
    // it is the 320px picture that strands the words beside it.
    if (thumb.classList.contains('dl-chip')) return true;
    const block = blockAncestor(node, root);
    if ((block || root).textContent.trim() === hit) return true;
    const row = el('div', 'preview-row');
    row.appendChild(thumb);
    if (block && block.parentNode) block.parentNode.insertBefore(row, block.nextSibling);
    else root.appendChild(row);
    return false;
  }

  function upgradeImageLinks(root) {
    for (const link of Array.from(root.querySelectorAll('a.file-link'))) {
      const p = link.getAttribute('title') || link.textContent || '';
      const thumb = imageThumb(p, p.split('/').pop());
      if (!thumb) continue;
      if (placePreview(link, root, link.textContent.trim(), thumb)) link.replaceWith(thumb);
    }
    if (imageUris.size || downloadable.size) upgradeImagePathsInText(root);
  }

  /**
   * Replace bare image paths in rendered text with thumbnails.
   *
   * Markdown leaves a path like /tmp/shot.png as plain text, so there is no
   * anchor to upgrade — yet "saved to /tmp/shot.png" is exactly where a preview
   * is wanted. Only exact matches against paths the host vouched for are
   * touched, so this can never mangle unrelated prose, and <pre> blocks are left
   * alone: a path quoted in a code listing is being shown as text on purpose.
   */
  function upgradeImagePathsInText(root) {
    const paths = Array.from(new Set([...imageUris.keys(), ...downloadable.keys()])).sort(
      (a, b) => b.length - a.length,
    );
    const walk = (node) => {
      for (const child of Array.from(node.childNodes)) {
        if (child.nodeType === 1) {
          if (
            child.tagName === 'PRE' ||
            child.classList.contains('img-thumb') ||
            child.classList.contains('dl-chip')
          ) {
            continue;
          }
          walk(child);
          continue;
        }
        if (child.nodeType !== 3) continue;
        const text = child.nodeValue;
        const hit = paths.find((p) => text.includes(p));
        if (!hit) continue;
        const thumb = imageThumb(hit, hit.split('/').pop()) ?? downloadChip(hit);
        if (!thumb) continue;
        const at = text.indexOf(hit);
        const inline = placePreview(child, root, hit, thumb);
        const frag = document.createDocumentFragment();
        if (at > 0) frag.appendChild(document.createTextNode(text.slice(0, at)));
        frag.appendChild(inline ? thumb : rawFileLink(hit, hit.split('/').pop()));
        const rest = text.slice(at + hit.length);
        if (rest) frag.appendChild(document.createTextNode(rest));
        child.replaceWith(frag);
        // The remainder may hold further paths; re-walk the parent to catch them.
        walk(node);
        return;
      }
    };
    walk(root);
  }

  function renderMarkdown(md) {
    const root = el('div', 'md');
    if (window.marked && window.DOMPurify) {
      if (!markedConfigured) {
        window.marked.use({ gfm: true, breaks: true });
        markedConfigured = true;
      }
      root.innerHTML = window.DOMPurify.sanitize(window.marked.parse(md));
      // Horizontal scroll containment for wide tables.
      for (const table of Array.from(root.querySelectorAll('table'))) {
        const wrap = el('div', 'table-wrap');
        table.parentNode.insertBefore(wrap, table);
        wrap.appendChild(table);
      }
    } else {
      const pre = el('pre');
      pre.appendChild(el('code', null, md));
      root.appendChild(pre);
    }
    upgradeImageLinks(root);
    return root;
  }

  // ---------- streaming / status --------------------------------------------

  // Live delta text is a PREVIEW: raw textContent, no markdown. The complete
  // block always arrives afterwards as an 'assistant_text' event, which is
  // what gets markdown-rendered. So a preview must never be left behind as
  // permanent DOM — releasing the reference without clearing it is what used
  // to strand raw '##'/'**' fragments, split mid-word at every tool call.
  let previewEls = [];
  // The raw buffer is the source of truth: once part of a preview is rendered
  // HTML, its textContent no longer round-trips. A WeakMap keeps a growing
  // multi-KB string out of the DOM.
  const previewRaw = new WeakMap();  // node -> accumulated raw text
  const previewStable = new WeakMap(); // node -> length of prefix already rendered
  let renderFrame = 0;

  function makePreview() {
    const node = el('div', 'assistant streaming');
    node.appendChild(el('div', 'stable'));
    node.appendChild(el('div', 'tail'));
    previewRaw.set(node, '');
    previewStable.set(node, -1);
    return node;
  }

  function appendPreviewText(node, text) {
    previewRaw.set(node, (previewRaw.get(node) || '') + text);
    scheduleRender();
  }

  function scheduleRender() {
    // Coalesce a burst of deltas into one parse — this is what keeps the
    // markdown re-render off the critical path on phones.
    if (renderFrame) return;
    renderFrame = requestAnimationFrame(renderPreviews);
  }

  function cancelRender() {
    if (renderFrame) {
      cancelAnimationFrame(renderFrame);
      renderFrame = 0;
    }
  }

  function renderPreviews() {
    renderFrame = 0;
    for (const node of previewEls) {
      const raw = previewRaw.get(node) || '';
      const split = splitStreamingMarkdown(raw);
      const stableEl = node.firstChild;
      const tailEl = node.lastChild;
      // The stable prefix only ever grows, so equal length means equal text —
      // and re-parsing settled markdown is exactly the flicker we're avoiding.
      if (previewStable.get(node) !== split.stable.length) {
        if (split.stable) stableEl.replaceChildren(renderMarkdown(split.stable));
        else stableEl.replaceChildren();
        previewStable.set(node, split.stable.length);
      }
      tailEl.textContent = split.tail;
    }
    keepWorkingLast();
    if (pinned) scrollToBottom();
  }

  function endStreaming() {
    if (streamingEl) {
      streamingEl.classList.remove('streaming');
      streamingEl = null;
    }
  }

  /** Drop preview fragments superseded by an authoritative assistant_text. */
  function dropPreviews() {
    cancelRender();
    for (const node of previewEls) node.remove();
    previewEls = [];
    streamingEl = null;
  }

  /**
   * Turn ended without an authoritative assistant_text (interrupt, error).
   * Render what streamed rather than discarding the user's text.
   */
  function settlePreviews() {
    cancelRender();
    for (const node of previewEls) {
      const raw = previewRaw.get(node) || '';
      if (raw.trim()) {
        node.classList.remove('streaming');
        node.replaceChildren(renderMarkdown(raw));
      } else {
        node.remove();
      }
    }
    previewEls = [];
    streamingEl = null;
  }

  let workingRow = null;
  /** When the turn now running began, so a stuck turn is obvious. */
  let runningSince = null;
  let elapsedTimer = null;

  /** "12s", "4m 12s", "1h 3m" — coarse enough to read at a glance. */
  function elapsedSince(startedAt) {
    const secs = Math.max(0, Math.round((Date.now() - startedAt) / 1000));
    if (secs < 60) return `${secs}s`;
    const mins = Math.floor(secs / 60);
    if (mins < 60) return `${mins}m ${secs % 60}s`;
    return `${Math.floor(mins / 60)}h ${mins % 60}m`;
  }

  function paintElapsed() {
    if (!workingRow || runningSince === null) return;
    const label = workingRow.querySelector('.working-since');
    if (!label) return;
    const started = clockTime(runningSince);
    // Start time answers "when", elapsed answers "how long" — a turn that is
    // stuck needs both without doing arithmetic against the wall clock.
    label.textContent = started
      ? `${started} · ${elapsedSince(runningSince)}`
      : elapsedSince(runningSince);
  }

  function setRunning(running, detail, startedAt) {
    // Single inline indicator riding at the bottom of the conversation:
    // spinner + label + elapsed + Stop.
    if (running) {
      if (!workingRow) {
        workingRow = el('div', 'working-row');
        workingRow.appendChild(el('span', 'spinner'));
        workingRow.appendChild(el('span', 'working-text', ''));
        workingRow.appendChild(el('span', 'meta working-since', ''));
        const stop = el('button', 'pill', 'Stop');
        stop.addEventListener('click', () => vscode.postMessage({ type: 'interrupt' }));
        workingRow.appendChild(stop);
      }
      // Only the first call starts the clock; later status events during the
      // same turn must not reset it.
      if (runningSince === null) runningSince = Number(startedAt) || Date.now();
      if (!elapsedTimer) elapsedTimer = setInterval(paintElapsed, 1000);
      workingRow.querySelector('.working-text').textContent = detail || 'Working…';
      paintElapsed();
      threadEl.appendChild(workingRow); // appending moves it to the end
    } else {
      runningSince = null;
      if (elapsedTimer) {
        clearInterval(elapsedTimer);
        elapsedTimer = null;
      }
      if (workingRow) workingRow.remove();
    }
  }

  /** Keep the inline working indicator below the newest content. */
  function keepWorkingLast() {
    if (workingRow && workingRow.parentNode === threadEl) threadEl.appendChild(workingRow);
  }

  function updateRing(tokens, windowSize) {
    if (typeof windowSize === 'number' && windowSize > 0) contextWindow = windowSize;
    if (typeof tokens !== 'number' || tokens <= 0) return;
    const pct = Math.min(1, tokens / contextWindow);
    ringBtn.hidden = false;
    const fg = ringBtn.querySelector('.ring-fg');
    fg.setAttribute('stroke-dashoffset', String(RING_CIRCUMFERENCE * (1 - pct)));
    ringBtn.classList.toggle('warn', pct >= 0.7 && pct < 0.9);
    ringBtn.classList.toggle('hot', pct >= 0.9);
    const pctText = pct < 0.01 ? '<1' : String(Math.round(pct * 100));
    ringBtn.title = `Context: ~${pctText}% of ${Math.round(contextWindow / 1000)}k tokens — click to compact`;
  }

  // ---------- diff rendering --------------------------------------------------

  function diffBlock(oldText, newText) {
    const pre = el('pre', 'io-pre diff');
    const addLines = (text, cls, prefix) => {
      for (const line of String(text ?? '').split('\n')) {
        pre.appendChild(el('span', `diff-line ${cls}`, prefix + line));
      }
    };
    addLines(oldText, 'del', '- ');
    addLines(newText, 'add', '+ ');
    return pre;
  }

  function newFileBlock(content) {
    const pre = el('pre', 'io-pre diff');
    for (const line of String(content ?? '').split('\n')) {
      pre.appendChild(el('span', 'diff-line add', '+ ' + line));
    }
    return pre;
  }

  // ---------- tool cards -------------------------------------------------------

  function toolDescription(input) {
    if (!input || typeof input !== 'object') return { text: '', path: null };
    if (typeof input.file_path === 'string') return { text: input.file_path, path: input.file_path };
    if (typeof input.path === 'string') return { text: input.path, path: input.path };
    if (typeof input.description === 'string') return { text: input.description, path: null };
    if (typeof input.command === 'string') return { text: input.command.split('\n')[0], path: null };
    if (typeof input.pattern === 'string') return { text: input.pattern, path: null };
    if (typeof input.url === 'string') return { text: input.url, path: null };
    if (typeof input.query === 'string') return { text: input.query, path: null };
    if (typeof input.prompt === 'string') return { text: input.prompt.slice(0, 120), path: null };
    return { text: '', path: null };
  }

  function buildToolBody(name, input) {
    const body = el('div', 'tool-body');
    if (name === 'Edit' && input && typeof input.old_string === 'string') {
      const row = el('div', 'io-row');
      row.appendChild(el('span', 'io-label', 'DIFF'));
      row.appendChild(diffBlock(input.old_string, input.new_string));
      body.appendChild(row);
      return body;
    }
    if (name === 'Write' && input && typeof input.content === 'string') {
      const row = el('div', 'io-row');
      row.appendChild(el('span', 'io-label', 'NEW'));
      row.appendChild(newFileBlock(input.content));
      body.appendChild(row);
      return body;
    }
    const inText = input && typeof input === 'object' && typeof input.command === 'string'
      ? input.command
      : pretty(input, 3000);
    const row = el('div', 'io-row');
    row.appendChild(el('span', 'io-label', 'IN'));
    row.appendChild(el('pre', 'io-pre', inText));
    body.appendChild(row);
    return body;
  }

  function renderTodoCard(input) {
    const card = el('div', 'tool-card todo-card');
    card.appendChild(el('div', 'todo-title', 'Update Todos'));
    const todos = input && Array.isArray(input.todos) ? input.todos : [];
    for (const todo of todos) {
      const status = todo.status === 'completed' ? 'done'
        : todo.status === 'in_progress' ? 'active' : '';
      const item = el('div', `todo-item ${status}`);
      item.appendChild(el('span', 'todo-check'));
      item.appendChild(el('span', 'todo-text',
        status === 'active' && todo.activeForm ? todo.activeForm : String(todo.content ?? '')));
      card.appendChild(item);
    }
    threadEl.appendChild(card);
  }

  /**
   * The badge naming the subagent that wrote a message.
   *
   * Several subagents write into this one transcript at once and their
   * messages arrive interleaved, so without a name the chat reads as one
   * confused voice. Colour comes from the name itself: the same agent keeps
   * the same colour for the whole conversation, and two working side by side
   * are told apart at a glance rather than by reading.
   */
  const AGENT_COLOURS = 8;

  /**
   * Colours are handed out in order of appearance, not hashed from the name.
   * A hash collides: with eight tints, two agents sharing one was likely
   * enough to see on the first try, and two agents the same colour is exactly
   * the confusion the badge exists to remove. Replay re-renders in the same
   * order, so an agent keeps its colour across a reload.
   */
  const agentTints = new Map();

  function agentTint(name) {
    let tint = agentTints.get(name);
    if (tint === undefined) {
      tint = String(agentTints.size % AGENT_COLOURS);
      agentTints.set(name, tint);
    }
    return tint;
  }

  function agentBadge(name) {
    const badge = el('span', 'agent-badge', name);
    badge.title = `Written by subagent: ${name}`;
    return badge;
  }

  /**
   * Marks a rendered block as a subagent's, when the event says it is. The
   * tint sits on the block so its rail and its badge are the same colour.
   */
  function withAgent(node, event) {
    if (!event || typeof event.agent !== 'string' || !event.agent) return node;
    node.classList.add('from-agent');
    node.dataset.tint = agentTint(event.agent);
    node.insertBefore(agentBadge(event.agent), node.firstChild);
    return node;
  }

  /**
   * What an empty session shows.
   *
   * A fresh panel was a bare grey rectangle above the composer: no greeting, no
   * state, and — for someone who has never signed in — no hint that the first
   * message is about to fail for a reason they cannot guess. The thread is the
   * only place a new user is looking, so the first thing to know goes there.
   */
  function renderEmptyState() {
    if (threadEl.childElementCount) return;
    const box = el('div', 'empty-state');
    box.appendChild(el('div', 'empty-title', `Ask ${ENGINE_NAMES[chatEngine]} anything about this folder.`));
    box.appendChild(
      el(
        'div',
        'empty-hint',
        'This session runs in a background daemon — reload the window, close the tab, ' +
          'or lose the connection and the turn keeps going.',
      ),
    );
    const signIn = el(
      'button',
      'empty-action',
      chatEngine === 'gemini'
        ? 'Not signed in to Gemini? Add a Google account'
        : chatEngine === 'codex'
          ? 'Not signed in to Codex? Add a ChatGPT account'
          : 'Not signed in to Claude? Add an account',
    );
    signIn.addEventListener('click', () =>
      vscode.postMessage({ type: ADD_ACCOUNT_MESSAGE[chatEngine] }),
    );
    box.appendChild(signIn);
    threadEl.appendChild(box);
  }

  /** Removes the empty state as soon as there is anything real to show. */
  function clearEmptyState() {
    const box = threadEl.querySelector('.empty-state');
    if (box) box.remove();
  }

  function renderToolUse(event) {
    endStreaming();
    if (!event.agent) settleThinking();
    if (event.toolName === 'TodoWrite') {
      renderTodoCard(event.input);
      return;
    }
    const card = el('div', 'tool-card');
    const head = el('div', 'tool-head');
    const dot = el('span', 'dot spin');
    head.appendChild(dot);
    if (event.agent) {
      card.classList.add('from-agent');
      card.dataset.tint = agentTint(event.agent);
      head.appendChild(agentBadge(event.agent));
    }
    head.appendChild(el('span', 'tool-name', event.toolName));
    const desc = toolDescription(event.input);
    if (desc.path) {
      const descWrap = el('span', 'tool-desc');
      descWrap.appendChild(fileLink(desc.path));
      head.appendChild(descWrap);
    } else {
      head.appendChild(el('span', 'tool-desc', desc.text));
    }
    head.appendChild(el('span', 'chevron', '▸'));
    card.appendChild(head);

    const body = buildToolBody(event.toolName, event.input);
    card.appendChild(body);
    head.addEventListener('click', () => card.classList.toggle('open'));
    threadEl.appendChild(card);
    if (event.toolUseId) toolCards.set(event.toolUseId, { body, dot });
  }

  // ---------- thinking ------------------------------------------------------
  //
  // Claude's summary of its thinking, as a card like a tool call's: collapsed
  // to one line, opened with a click. While it streams the line shows the
  // latest of it, so a long think reads as thinking rather than as a frozen
  // "Working...". The finished block then arrives as a 'thinking' event and
  // settles the same card, open or closed as you left it.

  let liveThinking = null; // { card, dot, desc, body, raw }

  /** The last non-empty line, short enough for the card's one line. */
  function thinkingLine(text, fromEnd) {
    const lines = String(text).split('\n').map((l) => l.trim()).filter(Boolean);
    const line = (fromEnd ? lines[lines.length - 1] : lines[0]) || '';
    return line.replace(/\*\*/g, '');
  }

  function makeThinkingCard(event) {
    const card = el('div', 'tool-card thinking-card');
    const head = el('div', 'tool-head');
    const dot = el('span', 'dot think');
    head.appendChild(dot);
    if (event && event.agent) {
      card.classList.add('from-agent');
      card.dataset.tint = agentTint(event.agent);
      head.appendChild(agentBadge(event.agent));
    }
    head.appendChild(el('span', 'tool-name', 'Thinking'));
    const desc = el('span', 'tool-desc', '');
    head.appendChild(desc);
    head.appendChild(el('span', 'chevron', '▸'));
    const body = el('div', 'tool-body thinking-body');
    card.appendChild(head);
    card.appendChild(body);
    head.addEventListener('click', () => card.classList.toggle('open'));
    return { card, dot, desc, body, raw: '' };
  }

  /**
   * Only the newest stretch of thinking is shown: the earlier ones are what
   * Claude moved past, and a thread of them read as noise between the work.
   */
  function showOnlyLastThinking() {
    const cards = threadEl.querySelectorAll('.thinking-card');
    cards.forEach((c, i) => c.classList.toggle('superseded', i < cards.length - 1));
  }

  function appendThinking(text) {
    if (!liveThinking) {
      endStreaming();
      liveThinking = makeThinkingCard(null);
      liveThinking.dot.classList.add('spin');
      threadEl.appendChild(liveThinking.card);
      showOnlyLastThinking();
      setRunning(true);
    }
    liveThinking.raw += text;
    liveThinking.desc.textContent = thinkingLine(liveThinking.raw, true);
    liveThinking.body.textContent = liveThinking.raw;
    keepWorkingLast();
    if (pinned) scrollToBottom();
  }

  /** The finished block: settle the live card, or draw one for a block from history. */
  function renderThinking(event) {
    const t = liveThinking && !event.agent ? liveThinking : makeThinkingCard(event);
    if (t === liveThinking) liveThinking = null;
    else {
      threadEl.appendChild(t.card);
      showOnlyLastThinking();
    }
    t.dot.classList.remove('spin');
    t.desc.textContent = thinkingLine(event.text, false);
    t.body.replaceChildren(renderMarkdown(event.text));
  }

  /** A turn ended with thinking still open (stopped, failed): keep what streamed. */
  function settleThinking() {
    if (!liveThinking) return;
    liveThinking.dot.classList.remove('spin');
    if (!liveThinking.raw.trim()) liveThinking.card.remove();
    liveThinking = null;
  }

  function renderToolResult(event) {
    const entry = event.toolUseId ? toolCards.get(event.toolUseId) : undefined;
    if (entry) {
      const row = el('div', 'io-row' + (event.isError ? ' err' : ''));
      row.appendChild(el('span', 'io-label', 'OUT'));
      row.appendChild(el('pre', 'io-pre', event.summary));
      entry.body.appendChild(row);
      entry.dot.classList.remove('spin');
      entry.dot.classList.add(event.isError ? 'err' : 'ok');
      return;
    }
    const card = el('div', 'tool-card');
    const head = el('div', 'tool-head');
    head.appendChild(el('span', 'dot ' + (event.isError ? 'err' : 'ok')));
    head.appendChild(el('span', 'tool-name', event.isError ? 'tool error' : 'tool result'));
    head.appendChild(el('span', 'tool-desc', ''));
    head.appendChild(el('span', 'chevron', '▸'));
    const body = el('div', 'tool-body');
    const row = el('div', 'io-row' + (event.isError ? ' err' : ''));
    row.appendChild(el('span', 'io-label', 'OUT'));
    row.appendChild(el('pre', 'io-pre', event.summary));
    body.appendChild(row);
    card.appendChild(head);
    card.appendChild(body);
    head.addEventListener('click', () => card.classList.toggle('open'));
    threadEl.appendChild(card);
  }

  // ---------- question cards (AskUserQuestion) ---------------------------------

  function renderQuestionCard(event) {
    const card = el('div', 'permission question');
    card.dataset.requestId = event.requestId;
    const answers = {}; // question -> label(s)
    const picked = {}; // question -> Set for multiSelect

    const submit = el('button', null, 'Answer');
    submit.disabled = true;

    const refresh = () => {
      submit.disabled = event.questions.some((q) => {
        const value = q.multiSelect ? (picked[q.question] || new Set()).size === 0 : !answers[q.question];
        return value;
      });
      // Single question, single select: answer immediately on click.
      if (!submit.disabled && event.questions.length === 1 && !event.questions[0].multiSelect) {
        send();
      }
    };

    const send = () => {
      for (const q of event.questions) {
        if (q.multiSelect) answers[q.question] = [...(picked[q.question] || [])].join(', ');
      }
      vscode.postMessage({ type: 'permission', requestId: event.requestId, allow: true, answers });
      submit.disabled = true;
    };

    for (const q of event.questions) {
      const block = el('div', 'q-block');
      const head = el('div', 'q-head');
      head.appendChild(el('span', 'q-chip', q.header || 'Question'));
      block.appendChild(head);
      block.appendChild(el('div', 'q-text', q.question));
      const opts = el('div', 'q-options');
      for (const option of q.options || []) {
        const btn = el('button', 'opt-btn', option.label);
        if (option.description) btn.title = option.description;
        btn.addEventListener('click', () => {
          if (q.multiSelect) {
            const set = (picked[q.question] ||= new Set());
            if (set.has(option.label)) {
              set.delete(option.label);
              btn.classList.remove('selected');
            } else {
              set.add(option.label);
              btn.classList.add('selected');
            }
          } else {
            answers[q.question] = option.label;
            for (const other of opts.querySelectorAll('.opt-btn')) other.classList.remove('selected');
            btn.classList.add('selected');
          }
          refresh();
        });
        opts.appendChild(btn);
      }
      // Free-text "Other" answer, provided automatically per the tool contract.
      const otherBtn = el('button', 'opt-btn other', 'Other…');
      const otherInput = el('input', 'other-input');
      otherInput.placeholder = 'Type your own answer, Enter to set';
      otherInput.hidden = true;
      otherBtn.addEventListener('click', () => {
        otherInput.hidden = false;
        otherInput.focus();
      });
      otherInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && otherInput.value.trim()) {
          const text = otherInput.value.trim();
          if (q.multiSelect) (picked[q.question] ||= new Set()).add(text);
          else answers[q.question] = text;
          for (const other of opts.querySelectorAll('.opt-btn')) other.classList.remove('selected');
          otherBtn.classList.add('selected');
          otherBtn.textContent = text;
          refresh();
        }
      });
      opts.appendChild(otherBtn);
      block.appendChild(opts);
      block.appendChild(otherInput);
      card.appendChild(block);
    }

    const actions = el('div', 'perm-actions');
    if (!(event.questions.length === 1 && !event.questions[0].multiSelect)) {
      actions.appendChild(submit);
    }
    submit.addEventListener('click', send);
    card.appendChild(actions);
    card.appendChild(el('div', 'perm-note', 'Claude is waiting for your answer — survives reloads.'));
    threadEl.appendChild(card);
    return card;
  }

  // ---------- events ------------------------------------------------------------

  /** HH:mm in local time — what "when was this sent" means to a reader. */
  function clockTime(ts) {
    const ms = Number(ts);
    // Guard falsy as well as NaN: a missing stamp coerces to 0, which would
    // render 1970 rather than nothing.
    if (!ms || Number.isNaN(ms)) return '';
    const d = new Date(ms);
    if (Number.isNaN(d.getTime())) return '';
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  }

  function renderEvent(event, ts) {
    clearEmptyState();
    switch (event.type) {
      case 'user_message': {
        endStreaming();
        for (const a of event.attachments || []) {
          if (a.kind === 'image') conversationImages += 1;
        }
        const box = el('div', 'user-msg');
        const textEl = el('div', null, displayUserText(event.text));
        // User text is plain, not markdown, so it never passes through
        // renderMarkdown — upgrade it here or a path the user typed never previews.
        if (imageUris.size || downloadable.size) upgradeImagePathsInText(textEl);
        box.appendChild(textEl);
        if (Array.isArray(event.attachments) && event.attachments.length) {
          const row = el('div', 'user-chips');
          for (const a of event.attachments) {
            const thumb = a.path ? imageThumb(a.path, a.label) : null;
            if (thumb) {
              row.appendChild(thumb);
            } else if (a.kind === 'file') {
              const chip = el('span', 'chip');
              chip.appendChild(fileLink(a.label));
              row.appendChild(chip);
            } else {
              row.appendChild(el('span', 'chip', `▣ ${a.label}`));
            }
          }
          box.appendChild(row);
        }
        // The bar and its menu read the prompt back off the element, so the
        // displayed text has to live there rather than in a parallel list.
        box.dataset.prompt = displayUserText(event.text);
        threadEl.appendChild(box);
        markPromptsStale();
        schedulePromptBar();
        break;
      }
      case 'thinking':
        renderThinking(event);
        break;
      case 'assistant_text': {
        // Authoritative text for this block — supersedes every preview
        // fragment, including ones stranded above tool cards.
        dropPreviews();
        settleThinking();
        const wrap = el('div', 'assistant');
        wrap.appendChild(renderMarkdown(event.text));
        threadEl.appendChild(withAgent(wrap, event));
        break;
      }
      case 'tool_use':
        renderToolUse(event);
        break;
      case 'tool_result':
        renderToolResult(event);
        break;
      case 'permission_request': {
        endStreaming();
        const card = el('div', 'permission');
        card.dataset.requestId = event.requestId;
        card.appendChild(el('div', 'perm-title', `Allow ${event.toolName}?`));
        const body = buildToolBody(event.toolName, event.input);
        body.style.display = 'block';
        card.appendChild(body);
        const actions = el('div', 'perm-actions');
        const allow = el('button', null, 'Allow');
        const deny = el('button', 'secondary', 'Deny');
        allow.addEventListener('click', () =>
          vscode.postMessage({ type: 'permission', requestId: event.requestId, allow: true }));
        deny.addEventListener('click', () =>
          vscode.postMessage({ type: 'permission', requestId: event.requestId, allow: false }));
        actions.appendChild(allow);
        actions.appendChild(deny);
        card.appendChild(actions);
        card.appendChild(el('div', 'perm-note',
          'Waiting for you — this survives reloads; answer whenever.'));
        threadEl.appendChild(card);
        pinWaiting(event.requestId, `Allow ${event.toolName}?`, card);
        break;
      }
      case 'question_request': {
        endStreaming();
        const card = renderQuestionCard(event);
        const first = event.questions && event.questions[0];
        pinWaiting(event.requestId, first ? first.question : 'Claude asked a question', card);
        break;
      }
      case 'permission_resolved': {
        unpinWaiting(event.requestId);
        const card = threadEl.querySelector(`.permission[data-request-id="${event.requestId}"]`);
        if (card) {
          card.classList.add('resolved');
          const note = card.querySelector('.perm-note');
          if (note) {
            note.textContent = event.answers
              ? Object.entries(event.answers).map(([, v]) => v).join(' · ')
              : event.allowed ? 'Allowed' : 'Denied';
          }
        }
        break;
      }
      case 'status': {
        if (event.status === 'running') setRunning(true, event.detail, ts);
        else {
          settlePreviews();
          settleThinking();
          setRunning(false);
          // A chat moving between engines is said in the thread, where the answers change voice.
          if (event.status !== 'error' && /^(Now|Back) on (Claude|Gemini|Codex)\b/.test(event.detail || '')) {
            threadEl.appendChild(el('div', 'meta engine-move', event.detail));
          }
          if (event.status === 'error') {
            const notice = el('div', 'meta error', `⚠︎ ${event.detail || 'error'}`);
            // An expired login is one click away from fixed, and the panel
            // knows which account stopped working. Telling someone to go and
            // find a command instead is homework, not a fix.
            if (event.action === 'signin') {
              const button = el('button', 'notice-action',
                event.account ? `Sign in to "${event.account}"` : 'Sign in to Claude');
              button.addEventListener('click', () => {
                button.disabled = true;
                vscode.postMessage({ type: 'addAccount', account: event.account ?? null });
              });
              notice.appendChild(button);
            }
            // A Codex login that lapsed: the same one click, on the Codex account.
            if (event.action === 'codexSignin') {
              const button = el('button', 'notice-action',
                event.account ? `Sign in to Codex "${event.account}"` : 'Sign in to Codex');
              button.addEventListener('click', () => {
                button.disabled = true;
                vscode.postMessage({ type: 'addCodexAccount', account: event.account ?? null });
              });
              notice.appendChild(button);
            }
            // Out of one engine everywhere, with another signed in: offered, never done for you.
            if (event.action === 'gemini' || event.action === 'claude' || event.action === 'codex') {
              const target = event.action;
              const button = el('button', 'notice-action', `Continue on ${ENGINE_NAMES[target]}`);
              button.addEventListener('click', () => {
                button.disabled = true;
                vscode.postMessage({ type: 'setEngine', engine: target });
              });
              notice.appendChild(button);
            }
            threadEl.appendChild(notice);
          }
        }
        break;
      }
      case 'result': {
        settlePreviews();
        settleThinking();
        const bits = [];
        // Sent-at time leads the line: it is the one part that answers "when",
        // and it reads naturally before the cost of the turn.
        const time = clockTime(ts);
        if (time) bits.push(time);
        if (typeof event.durationMs === 'number') bits.push(`${(event.durationMs / 1000).toFixed(1)}s`);
        if (typeof event.turnTokens === 'number') {
          bits.push(
            event.turnTokens >= 1000
              ? `${(event.turnTokens / 1000).toFixed(1)}k tokens`
              : `${event.turnTokens} tokens`,
          );
        }
        threadEl.appendChild(el('div', 'meta', bits.length ? bits.join(' · ') : 'done'));
        updateRing(event.contextTokens, event.contextWindow);
        setRunning(false);
        break;
      }
    }
    keepWorkingLast();
    if (pinned) scrollToBottom();
  }

  function applyPermissionMode(mode) {
    bypass = mode === 'bypassPermissions';
    permToggle.classList.toggle('active', bypass);
  }

  // ---------- dynamic model / effort options (from the SDK, never hardcoded) --

  const ALL_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
  /** The fixed reserve choices beside Custom; 0 is Off. */
  const RESERVE_CHOICES = [0, 50, 70];
  let modelInfos = [];
  /** What runs this chat: 'claude', 'gemini' (Antigravity) or 'codex' (OpenAI Codex). */
  let chatEngine = 'claude';
  /**
   * The engines other than Claude, as the server reports them. Each: signed in
   * (`ready`, so a chat may move there), installed (even if not signed in),
   * the tightest limit of its active account (`quotaLabel`, e.g. "7d 100% left"
   * or "5h 21%") and whether that is used up, its models
   * ([{ value, displayName, effortLevels }]), its accounts (null when an older
   * server does not list them) and the account this chat runs on there
   * (`{ name, dir }`, null when the server does not say).
   */
  const engines = {
    gemini: { ready: false, installed: false, quotaLabel: '', exhausted: false, models: [], accounts: null, chatAccount: null },
    codex: { ready: false, installed: false, quotaLabel: '', exhausted: false, models: [], accounts: null, chatAccount: null },
  };
  let currentModel = '';
  /** What the SDK says is answering, which the preference does not decide. */
  let activeModel = '';
  let currentEffort = '';
  let accountInfos = [];
  /**
   * The account this chat runs on, as the server says: `{ name, dir }`, dir
   * null for the default. Null when the server does not say (older than
   * per-chat accounts), and the menu then keeps the server-wide switch.
   */
  let chatAccount = null;
  function setChatAccount(info) {
    chatAccount = info && typeof info.account === 'string'
      ? { name: info.account, dir: info.accountDir ?? null }
      : null;
  }
  /**
   * The Google and ChatGPT accounts this chat runs on, from session info
   * (`geminiAccount`, `codexAccount`); null when the server does not say.
   */
  function setEngineAccounts(info) {
    engines.gemini.chatAccount = info && typeof info.geminiAccount === 'string'
      ? { name: info.geminiAccount, dir: info.geminiAccountDir ?? null }
      : null;
    engines.codex.chatAccount = info && typeof info.codexAccount === 'string'
      ? { name: info.codexAccount, dir: info.codexAccountDir ?? null }
      : null;
  }

  const modelMenu = el('div', 'attach-menu model-menu');
  modelMenu.hidden = true;
  document.getElementById('composer').appendChild(modelMenu);

  // Anchored right, under the chip it belongs to, rather than left like the
  // attachment and model menus.
  const agentsMenu = el('div', 'attach-menu agents-menu');
  agentsMenu.hidden = true;
  document.getElementById('composer').appendChild(agentsMenu);
  agentsChip.addEventListener('click', (e) => {
    e.stopPropagation();
    if (agentsMenu.hidden) {
      renderAgentsMenu();
      agentsMenu.hidden = false;
    } else {
      agentsMenu.hidden = true;
    }
  });

  function modelLabel(value) {
    if (chatEngine !== 'claude') {
      const list = engines[chatEngine].models;
      const find = (v) => list.find((m) => m.value === v);
      if (!value) return activeModel ? (find(activeModel)?.displayName || activeModel) : ENGINE_NAMES[chatEngine];
      return find(value)?.displayName || value;
    }
    if (!value) {
      // Nothing chosen does not mean "the default model". Every session
      // resumes, and a resumed conversation with no model passed continues on
      // whatever its transcript recorded -- so this said "default" over tabs that were
      // answering from claude-opus-5. When the SDK has told us what is really
      // running, say that instead of a word that only looked like an answer.
      return activeModel ? modelName(activeModel) : 'default';
    }
    const info = modelInfos.find((m) => m.value === value);
    return (info && info.displayName) || value;
  }

  /** A resolved model id as the probe would name it, else the id itself. */
  function modelName(resolved) {
    const info = modelInfos.find(
      (m) => m.resolvedModel === resolved || m.value === resolved,
    );
    return (info && info.displayName) || resolved;
  }

  /** Effort levels the selected model supports; empty when the model has none (e.g. Gemini Orchestrator). */
  function effortLevels() {
    if (chatEngine !== 'claude') {
      const list = engines[chatEngine].models;
      const effective = currentModel || activeModel || (list[0] && list[0].value) || '';
      const info = list.find((m) => m.value === effective);
      if (info && Array.isArray(info.effortLevels)) return info.effortLevels;
      return list.some((m) => Array.isArray(m.effortLevels)) ? ['low', 'medium', 'high', 'xhigh'] : [];
    }
    const info = modelInfos.find((m) => m.value === currentModel);
    return info && Array.isArray(info.effortLevels) && info.effortLevels.length
      ? info.effortLevels
      : ALL_EFFORTS;
  }

  function renderPill() {
    modelPillLabel.replaceChildren();
    modelPillLabel.appendChild(el('span', 'pill-model', modelLabel(currentModel)));
    // Separate span so narrow viewports can drop the effort and keep the model
    // name whole, rather than ellipsizing mid-token.
    if (currentEffort) {
      modelPillLabel.appendChild(el('span', 'pill-effort', ` · ${currentEffort}`));
    }
    modelPill.title =
      chatEngine !== 'claude' && effortLevels().length === 0 && !currentEffort
        ? `Model: ${modelLabel(currentModel)}`
        : `Model: ${modelLabel(currentModel)} — Effort: ${currentEffort || 'default'}`;
  }

  function menuChoice(label, selected, onPick) {
    const btn = el('button', 'menu-item');
    btn.appendChild(el('span', 'menu-check', selected ? '✓' : ''));
    btn.appendChild(el('span', null, label));
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      onPick();
    });
    return btn;
  }

  /**
   * Engine choice, offered once Antigravity or Codex is installed/signed in (or
   * the chat is already on one). Each engine past Claude is listed only when
   * it is there: installed but signed out, it offers the sign-in instead.
   */
  function renderEngineSection() {
    const shown = OTHER_ENGINES.filter((name) => {
      const engine = engines[name];
      return engine.ready || engine.installed || chatEngine === name;
    });
    if (shown.length === 0) return;
    modelMenu.appendChild(el('div', 'menu-title', 'Engine'));
    modelMenu.appendChild(
      menuChoice('Claude', chatEngine === 'claude', () => {
        modelMenu.hidden = true;
        if (chatEngine !== 'claude') vscode.postMessage({ type: 'setEngine', engine: 'claude' });
      }),
    );
    for (const name of shown) {
      const engine = engines[name];
      if (!engine.ready && chatEngine !== name) {
        const item = menuChoice(`${ENGINE_NAMES[name]} — not signed in`, false, () => {
          modelMenu.hidden = true;
          vscode.postMessage({ type: ADD_ACCOUNT_MESSAGE[name] });
        });
        item.classList.add('account-unauthed');
        item.appendChild(el('span', 'account-usage', 'Sign in…'));
        modelMenu.appendChild(item);
        continue;
      }
      const label = engine.quotaLabel ? `${ENGINE_NAMES[name]} · ${engine.quotaLabel}` : ENGINE_NAMES[name];
      const item = menuChoice(label, chatEngine === name, () => {
        modelMenu.hidden = true;
        if (chatEngine !== name) vscode.postMessage({ type: 'setEngine', engine: name });
      });
      if (engine.exhausted) item.classList.add('quota-exhausted');
      modelMenu.appendChild(item);
    }
  }

  /** What each engine's account section says and sends. */
  const ENGINE_ACCOUNTS = {
    gemini: {
      setSession: 'setSessionGeminiAccount',
      setAll: 'setGeminiAccount',
      addAnotherLabel: 'Log in to another Google account…',
      addFirstLabel: 'Sign in to Gemini…',
    },
    codex: {
      setSession: 'setSessionCodexAccount',
      setAll: 'setCodexAccount',
      addAnotherLabel: 'Log in to another ChatGPT account…',
      addFirstLabel: 'Sign in to Codex…',
    },
  };

  /** On Gemini or Codex: its models, their thinking levels (when supported), and its accounts. */
  function renderEngineModels(name) {
    const engine = engines[name];
    const list = engine.models;
    modelMenu.appendChild(el('div', 'menu-title', 'Model'));
    const activeLabel = activeModel ? (list.find((m) => m.value === activeModel)?.displayName || activeModel) : '';
    const models = [
      { value: '', label: activeLabel && !currentModel ? `default (${activeLabel})` : 'default' },
    ].concat(
      list.map((m) => ({ value: m.value, label: m.displayName || m.value })),
    );
    if (currentModel && !models.some((m) => m.value === currentModel)) {
      models.push({ value: currentModel, label: currentModel });
    }
    for (const entry of models) {
      modelMenu.appendChild(
        menuChoice(entry.label, entry.value === currentModel, () => {
          currentModel = entry.value;
          const nextLevels = effortLevels();
          if (currentEffort && !nextLevels.includes(currentEffort)) currentEffort = '';
          vscode.postMessage({ type: 'setOptions', model: currentModel });
          renderPill();
          if (nextLevels.length > 0) renderModelMenu();
          else modelMenu.hidden = true;
        }),
      );
    }
    const levels = effortLevels().slice();
    if (levels.length > 0 || currentEffort) {
      modelMenu.appendChild(el('div', 'menu-title', 'Effort'));
      if (currentEffort && !levels.includes(currentEffort)) levels.push(currentEffort);
      const efforts = [{ value: '', label: 'default' }].concat(levels.map((l) => ({ value: l, label: l })));
      for (const entry of efforts) {
        modelMenu.appendChild(
          menuChoice(entry.label, entry.value === currentEffort, () => {
            currentEffort = entry.value;
            vscode.postMessage({ type: 'setOptions', effort: currentEffort });
            renderPill();
            modelMenu.hidden = true;
          }),
        );
      }
    }
    if (engine.accounts !== null) {
      const words = ENGINE_ACCOUNTS[name];
      renderAccountSection({
        accounts: engine.accounts,
        chatAcc: engine.chatAccount,
        showEmail: true,
        onSetSession: (account) => {
          vscode.postMessage({ type: words.setSession, configDir: account.configDir });
          engine.chatAccount = { name: account.name, dir: account.configDir ?? null };
        },
        onSetAll: (configDir) => vscode.postMessage({ type: words.setAll, configDir }),
        onAdd: (account) => vscode.postMessage({ type: ADD_ACCOUNT_MESSAGE[name], ...(account ? { account } : {}) }),
        addAnotherLabel: words.addAnotherLabel,
        addFirstLabel: words.addFirstLabel,
      });
      if (name === 'codex') renderReserveSection(engine);
    }
  }

  /**
   * How much of the chat's Codex account to keep unused: Off, 50 %, 70 %, or a
   * custom 1-90 % the host asks for. Per account, as Claude's reserve is: it is
   * set on the account this chat runs on (or the active one when the server
   * does not say), and moving the chat shows the next account's.
   */
  function renderReserveSection(engine) {
    const accounts = engine.accounts || [];
    const account = engine.chatAccount
      ? accounts.find((a) => (a.configDir ?? null) === engine.chatAccount.dir)
      : accounts.find((a) => a.active);
    if (!account || account.signedIn === false) return;
    const current = typeof account.reservePercent === 'number' ? account.reservePercent : 0;
    modelMenu.appendChild(el('div', 'menu-title', `Reserve on ${account.name}`));
    const set = (extra) => {
      modelMenu.hidden = true;
      vscode.postMessage({ type: 'setCodexAccountReserve', configDir: account.configDir ?? null, ...extra });
    };
    for (const choice of RESERVE_CHOICES) {
      modelMenu.appendChild(
        menuChoice(choice === 0 ? 'Off' : `${choice}%`, current === choice, () => {
          if (current !== choice) set({ percent: choice });
          else modelMenu.hidden = true;
        }),
      );
    }
    const custom = current > 0 && !RESERVE_CHOICES.includes(current);
    modelMenu.appendChild(
      menuChoice(custom ? `Custom (${current}%)…` : 'Custom…', custom, () =>
        set({ custom: true, name: account.name, current }),
      ),
    );
  }

  /** Shared Account section renderer for Claude, Gemini and Codex accounts. */
  function renderAccountSection(cfg) {
    const { accounts, chatAcc, showEmail, onSetSession, onSetAll, onAdd, addAnotherLabel, addFirstLabel } = cfg;
    modelMenu.appendChild(el('div', 'menu-title', chatAcc ? 'Account for this chat' : 'Account'));
    for (const account of accounts) {
      const baseName = account.name;
      const label = account.signedIn === false
        ? `${baseName} — not signed in`
        : account.loginExpired
          ? `${baseName} — login expired`
          : baseName;
      const onIt = chatAcc
        ? (account.configDir ?? null) === chatAcc.dir
        : account.active;
      const item = menuChoice(label, onIt, () => {
        if (chatAcc) onSetSession(account);
        else onSetAll(account.configDir);
        modelMenu.hidden = true;
        if (account.loginExpired) offerRelogin(account, onAdd);
      });
      if (account.signedIn === false || account.loginExpired) {
        item.classList.add('account-unauthed');
      }
      // Which Google login a folder holds is the thing you choose by; the
      // folder name alone ("work") may not say. Dimmed, and the part that gives
      // way on a narrow panel, so the reading beside it stays whole.
      if (showEmail && account.email && account.email !== account.name) {
        const email = el('span', 'account-email', account.email);
        email.title = account.email;
        item.appendChild(email);
      }
      if (account.usageLabel) {
        const usageEl = el('span', 'account-usage', account.usageLabel);
        if (account.exhausted) usageEl.classList.add('quota-exhausted');
        item.appendChild(usageEl);
      }
      modelMenu.appendChild(item);
    }
    if (chatAcc && accounts.length > 1) {
      const everyDir = chatAcc.dir;
      modelMenu.appendChild(
        menuChoice(`Every chat on ${chatAcc.name}`, false, () => {
          onSetAll(everyDir);
          modelMenu.hidden = true;
        }),
      );
    }
    const signedInAlready = accounts.some((a) => a.signedIn !== false);
    modelMenu.appendChild(
      menuChoice(signedInAlready ? addAnotherLabel : addFirstLabel, false, () => {
        onAdd();
        modelMenu.hidden = true;
      }),
    );
  }

  function renderModelMenu() {
    modelMenu.replaceChildren();
    renderEngineSection();
    if (chatEngine !== 'claude') {
      renderEngineModels(chatEngine);
      return;
    }
    modelMenu.appendChild(el('div', 'menu-title', 'Model'));
    const models = [
      {
        value: '',
        // Named for what it actually resolves to here, when that is known: the
        // bare word claimed a model rather than reporting one.
        label: activeModel && !currentModel ? `default (${modelName(activeModel)})` : 'default',
      },
    ].concat(
      modelInfos
        .filter((m) => m.value !== 'default') // our '' entry already means default
        .map((m) => ({ value: m.value, label: m.displayName || m.value })),
    );
    // A persisted model the SDK doesn't list must stay visible and selected.
    if (currentModel && !models.some((m) => m.value === currentModel)) {
      models.push({ value: currentModel, label: currentModel });
    }
    for (const entry of models) {
      modelMenu.appendChild(
        menuChoice(entry.label, entry.value === currentModel, () => {
          currentModel = entry.value;
          vscode.postMessage({ type: 'setOptions', model: currentModel });
          renderPill();
          // Effort levels depend on the model, so redraw and stay open: model
          // then effort is the common two-step.
          renderModelMenu();
        }),
      );
    }
    modelMenu.appendChild(el('div', 'menu-title', 'Effort'));
    const levels = effortLevels().slice();
    if (currentEffort && !levels.includes(currentEffort)) levels.push(currentEffort);
    const efforts = [{ value: '', label: 'default' }].concat(
      levels.map((l) => ({ value: l, label: l })),
    );
    for (const entry of efforts) {
      modelMenu.appendChild(
        menuChoice(entry.label, entry.value === currentEffort, () => {
          currentEffort = entry.value;
          vscode.postMessage({ type: 'setOptions', effort: currentEffort });
          renderPill();
          modelMenu.hidden = true;
        }),
      );
    }
    renderAccountSection({
      accounts: accountInfos,
      chatAcc: chatAccount,
      showEmail: false,
      onSetSession: (account) => {
        vscode.postMessage({ type: 'setSessionAccount', configDir: account.configDir });
        chatAccount = { name: account.name, dir: account.configDir ?? null };
      },
      onSetAll: (configDir) => vscode.postMessage({ type: 'setAccount', configDir }),
      onAdd: (name) => vscode.postMessage({ type: 'addAccount', ...(name ? { account: name } : {}) }),
      addAnotherLabel: 'Log in to another account…',
      addFirstLabel: 'Sign in to Claude…',
    });
  }

  /**
   * Say that the account just chosen cannot sign in, and offer to fix it.
   *
   * The same notice an auth failure raises, only without spending a turn to
   * find out: rotation already knew this login was dead, so making you send a
   * message to be told is a fact withheld rather than a fact discovered.
   */
  function offerRelogin(account, startAdd) {
    const notice = el(
      'div',
      'meta error relogin',
      `⚠︎ The login for "${account.name}" has expired. It is the active account now, but a message will fail until you sign in again.`,
    );
    const button = el('button', 'notice-action', `Sign in to "${account.name}"`);
    button.addEventListener('click', () => {
      button.disabled = true;
      if (startAdd) startAdd(account.name);
      else vscode.postMessage({ type: 'addAccount', account: account.name });
    });
    notice.appendChild(button);
    threadEl.appendChild(notice);
    scrollToBottom();
  }

  // Where this conversation is working — not the window's repo, and not
  // necessarily the directory the session started in.
  /** Everywhere this conversation has work: its own checkout and any worktrees. */
  let workPlaces = [];

  function renderBranch(name, worktree, dir, places) {
    workPlaces = Array.isArray(places) ? places : [];
    if (!name) {
      branchChip.hidden = true;
      branchMenu.hidden = true;
      return;
    }
    // The host already decided what this chip says: a worktree name when one is
    // in play, otherwise the branch. Distinct glyph for a worktree — a line
    // splitting off the main one.
    branchChip.textContent = `${worktree ? '⋔' : '⎇'} ${name}`;
    branchChip.classList.toggle('wt', !!worktree);
    branchChip.title =
      workPlaces.length > 1 ? `${workPlaces.length} worktrees — tap to list them` : dir;
    branchChip.hidden = false;
  }

  /**
   * The list behind the chip.
   *
   * The chip can only ever name one place, and once subagents take worktrees of
   * their own it names none of them — it counts. The names lived in a tooltip,
   * which does not exist on a touch screen, so the one device where the count
   * is least informative was also the one that could not see past it.
   */
  const branchMenu = el('div', 'attach-menu branch-menu');
  branchMenu.hidden = true;
  document.getElementById('composer').appendChild(branchMenu);

  function renderBranchMenu() {
    branchMenu.replaceChildren();
    if (workPlaces.length === 0) {
      branchMenu.appendChild(el('div', 'menu-title', 'Not in a repository'));
      return;
    }
    branchMenu.appendChild(
      el('div', 'menu-title', workPlaces.length === 1 ? 'Working in' : `Working in ${workPlaces.length} places`),
    );
    for (const place of workPlaces) {
      const row = el('div', 'menu-item place-item');
      row.appendChild(el('span', 'menu-check', place.current ? '✓' : ''));
      row.appendChild(el('span', 'place-glyph', place.worktree ? '⋔' : '⎇'));
      const label = el('span', 'place-name', place.name);
      label.title = place.path;
      row.appendChild(label);
      // A worktree's name is usually the task it was cut for, not the branch it
      // is on, so both are worth showing when they differ.
      if (place.branch && place.branch !== place.name) {
        row.appendChild(el('span', 'place-branch', place.branch));
      }
      branchMenu.appendChild(row);
    }
  }

  branchChip.addEventListener('click', (e) => {
    e.stopPropagation();
    if (!branchMenu.hidden) {
      branchMenu.hidden = true;
      return;
    }
    renderBranchMenu();
    branchMenu.hidden = false;
  });

  // A long transcript is replayed in a window, newest first, because sending
  // and rendering tens of thousands of events blocks the webview outright.
  let loadEarlierRow = null;
  /** Seq of the oldest event currently rendered — the anchor when widening. */
  let firstRenderedSeq = null;
  /** Set while a "load earlier" round-trip is in flight. */
  let anchorSeq = null;
  function showLoadEarlier() {
    if (!loadEarlierRow) {
      loadEarlierRow = el('div', 'load-earlier');
      const btn = el('button', 'pill', 'Load earlier messages');
      btn.addEventListener('click', () => {
        btn.disabled = true;
        btn.textContent = 'Loading…';
        // Stay on the message being read: the widened replay re-renders the
        // whole thread, so remember where the current window began and scroll
        // back to it instead of landing at the bottom.
        anchorSeq = firstRenderedSeq;
        vscode.postMessage({ type: 'loadEarlier' });
      });
      loadEarlierRow.appendChild(btn);
    }
    threadEl.insertBefore(loadEarlierRow, threadEl.firstChild);
  }

  /** Drop every rendered event so a re-replay cannot duplicate the thread. */
  /**
   * Anything Claude is waiting on, pinned just above the composer.
   *
   * A permission or question card lives in the thread in chronological order,
   * but the conversation keeps scrolling while it waits — so the thing that
   * actually blocks progress scrolls out of sight and gets missed. The pin keeps
   * it next to the input until it is answered; the card itself stays where it is
   * so the transcript still reads in order.
   */
  const pinnedEl = document.getElementById('pinned');
  const waiting = new Map();

  function pinWaiting(requestId, label, card) {
    if (!requestId) return;
    waiting.set(requestId, { label, card });
    renderPinned();
  }

  function unpinWaiting(requestId) {
    if (!waiting.delete(requestId)) return;
    renderPinned();
  }

  function renderPinned() {
    pinnedEl.replaceChildren();
    // Only the oldest outstanding item: answering it usually unblocks the rest,
    // and a stack of pinned cards would eat the whole panel.
    const next = waiting.values().next();
    if (next.done) {
      pinnedEl.hidden = true;
      return;
    }
    const { label, card } = next.value;
    pinnedEl.hidden = false;
    const bar = el('div', 'pinned-bar');
    bar.appendChild(el('span', 'pinned-icon', '?'));
    bar.appendChild(el('span', 'pinned-label', label));
    if (waiting.size > 1) {
      bar.appendChild(el('span', 'pinned-more', `+${waiting.size - 1} more`));
    }
    const show = el('button', 'pinned-show', 'Show');
    show.addEventListener('click', () => {
      card.scrollIntoView({ block: 'center', behavior: 'smooth' });
      card.classList.add('flash');
      setTimeout(() => card.classList.remove('flash'), 1200);
    });
    bar.appendChild(show);
    pinnedEl.appendChild(bar);
  }

  function resetThread() {
    waiting.clear();
    renderPinned();
    dropPreviews();
    // Also stops the elapsed timer; nulling workingRow alone would leak it.
    setRunning(false);
    threadEl.replaceChildren();
    toolCards.clear();
    liveThinking = null;
    loadEarlierRow = null;
    firstRenderedSeq = null;
    agentTints.clear();
    promptEls = [];
    promptsStale = true;
    activePromptEl = null;
    promptMenu.hidden = true;
    promptBar.hidden = true;
    workingRow = null;
  }

  function renderChips(items) {
    chipsEl.replaceChildren();
    items.forEach((item, index) => {
      const chip = el('span', 'chip');
      const name = el('span', 'chip-label', `${item.kind === 'image' ? '▣ ' : '▤ '}${item.label}`);
      name.title = item.label;
      chip.appendChild(name);
      const remove = el('button', 'chip-x', '×');
      remove.setAttribute('aria-label', `Remove ${item.label}`);
      remove.addEventListener('click', () =>
        vscode.postMessage({ type: 'removeAttachment', index }));
      chip.appendChild(remove);
      chipsEl.appendChild(chip);
    });
    // Keep in-flight upload chips visible alongside confirmed attachments.
    for (const up of pendingUploads.values()) chipsEl.appendChild(up.chip);
    chipsEl.hidden = chipsEl.childElementCount === 0;
  }

  /**
   * The sign-in card: a link and a box for the code.
   *
   * Lives here rather than in a VS Code input box because Ctrl+V does not work
   * in those under code-server — VS Code binds it to a command that reads the
   * clipboard via navigator.clipboard.readText(), which Firefox refuses, so only
   * Ctrl+Shift+V pasted. Inside the webview the browser handles the keystroke
   * itself, the same way pasting an image into the composer already does.
   */
  let loginCard = null;
  function showLoginPrompt(msg) {
    dismissLoginPrompt();
    if (msg.engine === 'codex') {
      showCodexLoginPrompt(msg);
      return;
    }
    const isGemini = msg.engine === 'gemini';
    const card = el('div', 'login-card');
    card.appendChild(el('div', 'login-title', `Finish signing in to ${isGemini ? 'Gemini ' : ''}"${msg.name}"`));
    const hint = el('div', 'login-hint');
    hint.appendChild(
      document.createTextNode(
        isGemini
          ? 'Approve the Google sign-in in your browser, then paste the code or callback URL below. '
          : 'Approve the sign-in in your browser, then paste the code below. ',
      ),
    );
    const again = el('a', null, 'Open the link again');
    again.href = '#';
    again.addEventListener('click', (ev) => {
      ev.preventDefault();
      vscode.postMessage({ type: 'openExternal', url: msg.url });
    });
    hint.appendChild(again);
    card.appendChild(hint);

    const row = el('div', 'login-row');
    const input = el('input', 'login-input');
    input.type = 'password';
    input.placeholder = isGemini ? 'Paste the code or callback URL' : 'Paste the authorization code';
    input.autocomplete = 'off';
    const submit = el('button', 'login-submit', 'Sign in');
    const cancel = el('button', 'login-cancel', 'Cancel');
    row.appendChild(input);
    row.appendChild(submit);
    row.appendChild(cancel);
    card.appendChild(row);
    const status = el('div', 'login-status');
    card.appendChild(status);

    const send = () => {
      const code = input.value.trim();
      if (!code) {
        status.textContent = 'Enter the code first.';
        return;
      }
      submit.disabled = true;
      input.disabled = true;
      status.textContent = 'Signing in…';
      vscode.postMessage({
        type: 'loginCode',
        loginId: msg.loginId,
        code,
        ...(isGemini ? { engine: 'gemini' } : {}),
      });
    };
    submit.addEventListener('click', send);
    input.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter') send();
    });
    cancel.addEventListener('click', () => {
      vscode.postMessage({
        type: 'loginCancel',
        loginId: msg.loginId,
        ...(isGemini ? { engine: 'gemini' } : {}),
      });
      dismissLoginPrompt();
    });

    loginCard = { card, input, submit, status };
    threadEl.appendChild(card);
    card.scrollIntoView({ block: 'nearest' });
    input.focus();
  }

  /**
   * Codex signs in with a device code: open the page, sign in with ChatGPT,
   * type the code shown here. There is nothing to paste back, so the card
   * waits for the codexAccounts push that shows the account signed in.
   */
  function showCodexLoginPrompt(msg) {
    const card = el('div', 'login-card codex-login');
    card.appendChild(el('div', 'login-title', `Sign in to Codex "${msg.name}"`));
    card.appendChild(el('div', 'login-hint', 'Open the page, sign in with your ChatGPT account, and enter this code:'));

    const codeRow = el('div', 'login-row');
    const code = el('code', 'login-code', msg.userCode || '');
    code.title = 'The one-time code to enter on the page';
    const copyCode = el('button', 'login-cancel login-copy', 'Copy code');
    copyCode.addEventListener('click', () => {
      vscode.postMessage({ type: 'copyText', text: msg.userCode || '' });
      status.textContent = 'Code copied. Waiting for the sign-in…';
    });
    codeRow.appendChild(code);
    codeRow.appendChild(copyCode);
    card.appendChild(codeRow);

    const urlRow = el('div', 'login-row login-url-row');
    const url = el('span', 'login-url', msg.url);
    url.title = msg.url;
    const open = el('button', 'login-submit login-open', 'Open page');
    open.addEventListener('click', () => vscode.postMessage({ type: 'openExternal', url: msg.url }));
    const copyUrl = el('button', 'login-cancel login-copy', 'Copy link');
    copyUrl.addEventListener('click', () => vscode.postMessage({ type: 'copyText', text: msg.url }));
    const cancel = el('button', 'login-cancel', 'Cancel');
    cancel.addEventListener('click', () => {
      vscode.postMessage({ type: 'loginCancel', loginId: msg.loginId, engine: 'codex' });
      dismissLoginPrompt();
    });
    urlRow.appendChild(url);
    urlRow.appendChild(open);
    urlRow.appendChild(copyUrl);
    urlRow.appendChild(cancel);
    card.appendChild(urlRow);

    const status = el('div', 'login-status', 'Waiting for the sign-in…');
    card.appendChild(status);

    loginCard = { card, status, engine: 'codex', name: msg.name };
    threadEl.appendChild(card);
    card.scrollIntoView({ block: 'nearest' });
    open.focus();
  }

  /** A codexAccounts push that shows the account being signed in now signed in closes its card. */
  function noticeCodexSignIn(accounts) {
    if (!loginCard || loginCard.engine !== 'codex') return;
    const done = accounts.find((a) => a.name === loginCard.name && a.signedIn !== false && !a.loginExpired);
    if (!done) return;
    const who = done.email ? ` as ${done.email}` : '';
    loginCard.card.replaceChildren(el('div', 'login-title', `Signed in to Codex${who}.`));
    // Done: later pushes have nothing more to say to this card.
    loginCard.engine = 'done';
    const finished = loginCard;
    setTimeout(() => {
      if (loginCard === finished) dismissLoginPrompt();
    }, 6000);
  }

  function dismissLoginPrompt() {
    if (!loginCard) return;
    loginCard.card.remove();
    loginCard = null;
  }

  // ---------- /mcp: the chat's MCP servers ----------------------------------------

  /**
   * What `/mcp` shows in a terminal: every MCP server of this chat, grouped by
   * what wants attention, with sign-in, reconnect and switching on and off.
   * Typed `/mcp` opens this instead of going to Claude Code, whose own answer
   * is one line pointing at a terminal.
   */
  const MCP_GROUPS = [
    ['needs-auth', 'Needs sign-in'],
    ['failed', 'Failed'],
    ['pending', 'Connecting'],
    ['connected', 'Connected'],
    ['disabled', 'Disabled'],
    ['configured', 'Configured'],
  ];
  const MCP_POLL_MS = 3000;
  const mcp = {
    sheet: null,
    panel: null,
    loading: false,
    error: '',
    /** Server name -> what is running on it ('reconnect', 'signIn'...). */
    busy: new Map(),
    /** Server name -> why its last action failed. */
    rowErrors: new Map(),
    /** The sign-in waiting for its pasted address: { server, authUrl, redirectUri, status, sending }. */
    signIn: null,
    pollTimer: null,
    /** Whether the folded claude.ai connectors are shown; folded again each time the sheet opens. */
    foldOpen: false,
  };

  function isMcpCommand(text) {
    return /^\/mcp(\s|$)/i.test(text.trim());
  }

  /**
   * A claude.ai connector never signed in to at claude.ai: nothing here can sign
   * it in, and an account can carry dozens, so they sit folded at the end
   * instead of burying the servers that need you.
   */
  function isUnsignedConnector(server) {
    return server.scope === 'claudeai' && server.status === 'needs-auth';
  }

  function mcpSummary(allServers) {
    if (!allServers.length) return 'No MCP servers';
    const servers = allServers.filter((s) => !isUnsignedConnector(s));
    const unsigned = allServers.length - servers.length;
    const words = {
      'needs-auth': ['needs sign-in', 'need sign-in'],
      failed: ['failed', 'failed'],
      pending: ['connecting', 'connecting'],
      connected: ['connected', 'connected'],
      disabled: ['disabled', 'disabled'],
      configured: ['configured', 'configured'],
    };
    const parts = [];
    for (const [status] of MCP_GROUPS) {
      const n = servers.filter((s) => s.status === status).length;
      if (n) parts.push(`${n} ${words[status][n === 1 ? 0 : 1]}`);
    }
    if (unsigned) parts.push(`${unsigned} claude.ai not signed in`);
    return parts.join(' · ');
  }

  function openMcpPanel() {
    if (!mcp.sheet) {
      const sheet = el('div', 'mcp-sheet');
      sheet.setAttribute('role', 'dialog');
      sheet.setAttribute('aria-label', 'MCP servers');
      sheet.addEventListener('click', (ev) => {
        if (ev.target === sheet) closeMcpPanel();
      });
      sheet.addEventListener('keydown', (ev) => {
        if (ev.key === 'Escape') closeMcpPanel();
      });
      const card = el('div', 'mcp-card');
      sheet.appendChild(card);
      document.body.appendChild(sheet);
      mcp.sheet = sheet;
    }
    mcp.error = '';
    mcp.foldOpen = false;
    requestMcp('list');
    renderMcp();
    mcp.sheet.querySelector('.mcp-close')?.focus();
  }

  function closeMcpPanel() {
    stopMcpPoll();
    mcp.signIn = null;
    mcp.sheet?.remove();
    mcp.sheet = null;
    mcp.rowErrors.clear();
    inputEl.focus();
  }

  function requestMcp(action, server, extra) {
    if (action === 'list') mcp.loading = true;
    else if (action !== 'poll') mcp.busy.set(server, action);
    if (server) mcp.rowErrors.delete(server);
    vscode.postMessage({ type: 'mcp', action: action === 'poll' ? 'list' : action, ...(server ? { server } : {}), ...(extra || {}) });
    renderMcp();
  }

  function startMcpPoll() {
    stopMcpPoll();
    mcp.pollTimer = setInterval(() => {
      if (mcp.signIn && !mcp.signIn.sending) vscode.postMessage({ type: 'mcp', action: 'list' });
    }, MCP_POLL_MS);
  }

  function stopMcpPoll() {
    if (mcp.pollTimer) clearInterval(mcp.pollTimer);
    mcp.pollTimer = null;
  }

  function onMcpMessage(msg) {
    if (!mcp.sheet) return;
    if (msg.type === 'mcpPanel') {
      mcp.loading = false;
      mcp.error = '';
      mcp.panel = msg.panel;
      if (msg.server) {
        mcp.busy.delete(msg.server);
        if (msg.panel.error) mcp.rowErrors.set(msg.server, msg.panel.error);
      }
      const signing = mcp.signIn && msg.panel.servers.find((s) => s.name === mcp.signIn.server);
      // Finished: through the pasted address, or by Claude Code's own listener
      // when the browser runs on this machine.
      if (mcp.signIn && (!signing || signing.status === 'connected')) {
        mcp.signIn = null;
        stopMcpPoll();
      } else if (mcp.signIn && msg.action === 'callback') {
        mcp.signIn.sending = false;
        mcp.signIn.status = msg.panel.error || '';
      }
    } else if (msg.type === 'mcpSignIn') {
      mcp.busy.delete(msg.server);
      mcp.signIn = { server: msg.server, authUrl: msg.authUrl, redirectUri: msg.redirectUri, status: '', sending: false };
      startMcpPoll();
    } else if (msg.type === 'mcpError') {
      mcp.loading = false;
      if (msg.server) mcp.busy.delete(msg.server);
      if (msg.action === 'callback' && mcp.signIn && mcp.signIn.server === msg.server) {
        mcp.signIn.sending = false;
        mcp.signIn.status = msg.error;
      } else if (msg.server) {
        mcp.rowErrors.set(msg.server, msg.error);
      } else {
        mcp.error = msg.error;
      }
    }
    renderMcp();
  }

  function mcpButton(label, onClick, opts) {
    const b = el('button', opts && opts.primary ? 'mcp-btn' : 'mcp-btn secondary', label);
    b.type = 'button';
    if (opts && opts.disabled) b.disabled = true;
    b.addEventListener('click', onClick);
    return b;
  }

  function renderMcp() {
    if (!mcp.sheet) return;
    const card = mcp.sheet.querySelector('.mcp-card');
    // Keep what is being typed into the paste box across a re-render (a poll lands every few seconds).
    const typing = card.querySelector('.mcp-paste-input');
    const typed = typing ? typing.value : '';
    const hadFocus = typing && document.activeElement === typing;
    card.replaceChildren();

    const head = el('div', 'mcp-head');
    const titles = el('div', 'mcp-titles');
    titles.appendChild(el('div', 'mcp-title', 'MCP servers'));
    const servers = mcp.panel ? mcp.panel.servers : [];
    titles.appendChild(el('div', 'mcp-summary', mcp.loading && !mcp.panel ? 'Asking Claude Code…' : mcpSummary(servers)));
    head.appendChild(titles);
    const refresh = el('button', 'mcp-icon mcp-refresh', '↻');
    refresh.type = 'button';
    refresh.title = 'Refresh';
    refresh.setAttribute('aria-label', 'Refresh');
    refresh.disabled = mcp.loading;
    refresh.addEventListener('click', () => requestMcp('list'));
    const close = el('button', 'mcp-icon mcp-close', '×');
    close.type = 'button';
    close.title = 'Close';
    close.setAttribute('aria-label', 'Close');
    close.addEventListener('click', closeMcpPanel);
    head.appendChild(refresh);
    head.appendChild(close);
    card.appendChild(head);

    if (mcp.panel && mcp.panel.note) card.appendChild(el('div', 'mcp-note', mcp.panel.note));
    if (mcp.error) card.appendChild(el('div', 'mcp-error', mcp.error));

    const list = el('div', 'mcp-list');
    if (mcp.loading && !mcp.panel) list.appendChild(el('div', 'mcp-empty', 'Loading…'));
    else if (mcp.panel && !servers.length) list.appendChild(el('div', 'mcp-empty', 'This chat has no MCP servers.'));
    for (const [status, label] of MCP_GROUPS) {
      const group = servers.filter((s) => s.status === status && !isUnsignedConnector(s));
      if (!group.length) continue;
      list.appendChild(el('div', 'mcp-group', `${label} · ${group.length}`));
      for (const server of group) list.appendChild(renderMcpRow(server));
    }
    const unsigned = servers.filter(isUnsignedConnector);
    if (unsigned.length) renderMcpFold(list, unsigned);
    card.appendChild(list);

    const paste = card.querySelector('.mcp-paste-input');
    if (paste) {
      paste.value = typed || paste.value;
      if (hadFocus) paste.focus();
    }
  }

  /** The unsigned claude.ai connectors: one heading that opens to a compact list. */
  function renderMcpFold(list, servers) {
    const head = el('button', 'mcp-fold');
    head.type = 'button';
    head.setAttribute('aria-expanded', String(mcp.foldOpen));
    head.appendChild(el('span', 'mcp-fold-chevron'));
    head.appendChild(el('span', 'mcp-fold-label', `claude.ai connectors, not signed in · ${servers.length}`));
    head.addEventListener('click', () => {
      mcp.foldOpen = !mcp.foldOpen;
      renderMcp();
      mcp.sheet?.querySelector('.mcp-fold')?.focus();
    });
    list.appendChild(head);
    if (!mcp.foldOpen) return;
    list.appendChild(el('div', 'mcp-fold-note', 'Sign in to these on claude.ai, under Settings › Connectors.'));
    const box = el('div', 'mcp-fold-list');
    const byName = (s) => mcpConnectorName(s.name).toLowerCase();
    for (const server of [...servers].sort((x, y) => byName(x).localeCompare(byName(y)))) box.appendChild(renderMcpCompactRow(server));
    list.appendChild(box);
  }

  /** "claude.ai Gmail" is "Gmail" under a heading that already says claude.ai. */
  function mcpConnectorName(name) {
    return name.startsWith('claude.ai ') && name.length > 10 ? name.slice(10) : name;
  }

  function renderMcpCompactRow(server) {
    const row = el('div', 'mcp-row mcp-compact');
    row.dataset.server = server.name;
    const top = el('div', 'mcp-row-head');
    const name = el('span', 'mcp-name', mcpConnectorName(server.name));
    name.title = server.name;
    top.appendChild(name);
    const busy = mcp.busy.get(server.name);
    if (server.canToggle) {
      const actions = el('div', 'mcp-actions');
      actions.appendChild(mcpButton(busy === 'disable' ? 'Disabling…' : 'Disable', () => requestMcp('disable', server.name), { disabled: !!busy }));
      top.appendChild(actions);
    }
    row.appendChild(top);
    const failure = mcp.rowErrors.get(server.name);
    if (failure) row.appendChild(mcpErrorText(failure));
    return row;
  }

  function mcpStatusLabel(server) {
    switch (server.status) {
      case 'needs-auth': return 'Needs sign-in';
      case 'failed': return 'Failed';
      case 'pending': return 'Connecting…';
      case 'connected': return server.tools !== undefined ? `Connected · ${server.tools} ${server.tools === 1 ? 'tool' : 'tools'}` : 'Connected';
      case 'disabled': return 'Disabled';
      default: return 'Configured';
    }
  }

  function renderMcpRow(server) {
    const row = el('div', `mcp-row mcp-${server.status}`);
    row.dataset.server = server.name;
    const top = el('div', 'mcp-row-head');
    const dotClass = { connected: 'ok', failed: 'err', pending: 'think', 'needs-auth': 'warn' }[server.status] || 'off';
    top.appendChild(el('span', `dot ${dotClass}`));
    top.appendChild(el('span', 'mcp-name', server.name));
    top.appendChild(el('span', 'mcp-status', mcpStatusLabel(server)));
    row.appendChild(top);

    // A claude.ai connector is one thing to the owner, not a scope and a proxy transport.
    const meta =
      server.scope === 'claudeai'
        ? 'claude.ai connector'
        : [server.scope, server.transport === 'claudeai-proxy' ? '' : server.transport].filter(Boolean).join(' · ');
    if (meta || server.target) {
      const line = el('div', 'mcp-meta');
      if (meta) line.appendChild(el('span', 'mcp-scope', meta));
      if (server.target) {
        const target = el('span', 'mcp-target', server.target);
        target.title = server.target;
        line.appendChild(target);
      }
      row.appendChild(line);
    }
    if (server.error) row.appendChild(mcpErrorText(server.error));
    if (server.note) row.appendChild(el('div', 'mcp-row-note', server.note));
    const failure = mcp.rowErrors.get(server.name);
    if (failure && failure !== server.error) row.appendChild(mcpErrorText(failure));

    const busy = mcp.busy.get(server.name);
    const actions = el('div', 'mcp-actions');
    const signing = mcp.signIn && mcp.signIn.server === server.name;
    if (server.canSignIn && server.status !== 'connected' && !signing) {
      actions.appendChild(mcpButton(busy === 'signIn' ? 'Opening…' : 'Sign in', () => requestMcp('signIn', server.name), { primary: true, disabled: !!busy }));
    }
    if (server.canReconnect && server.status !== 'needs-auth') {
      actions.appendChild(mcpButton(busy === 'reconnect' ? 'Reconnecting…' : 'Reconnect', () => requestMcp('reconnect', server.name), { disabled: !!busy }));
    }
    if (server.canToggle) {
      const on = server.status !== 'disabled';
      const label = busy === 'enable' ? 'Enabling…' : busy === 'disable' ? 'Disabling…' : on ? 'Disable' : 'Enable';
      actions.appendChild(mcpButton(label, () => requestMcp(on ? 'disable' : 'enable', server.name), { disabled: !!busy }));
    }
    if (server.canSignOut) {
      actions.appendChild(mcpButton(busy === 'signOut' ? 'Signing out…' : 'Sign out', () => requestMcp('signOut', server.name), { disabled: !!busy }));
    }
    if (actions.childNodes.length) row.appendChild(actions);
    if (signing) row.appendChild(renderMcpPaste(server));
    return row;
  }

  /** A long error (a stack, a server's stderr) shows four lines until clicked. */
  function mcpErrorText(text) {
    const node = el('div', text.length > 220 ? 'mcp-err mcp-clamp' : 'mcp-err', text);
    if (text.length > 220) {
      node.title = 'Click to show all';
      node.addEventListener('click', () => node.classList.toggle('mcp-clamp'));
    }
    return node;
  }

  function renderMcpPaste(server) {
    const step = mcp.signIn;
    const box = el('div', 'mcp-paste');
    box.appendChild(el('div', 'mcp-paste-title', `Finish signing in to "${server.name}"`));
    box.appendChild(
      el(
        'div',
        'mcp-paste-hint',
        'Approve in the browser. If the browser runs on this machine, it finishes by itself. ' +
          'If it ends on a page that won’t load (localhost…), copy that page’s address and paste it here.',
      ),
    );
    const row = el('div', 'mcp-paste-row');
    const input = el('input', 'mcp-paste-input');
    input.type = 'text';
    input.autocomplete = 'off';
    input.spellcheck = false;
    input.placeholder = step.redirectUri ? `${step.redirectUri}?code=…` : 'http://localhost:…/callback?code=…';
    input.disabled = step.sending;
    const finish = () => {
      const url = input.value.trim();
      if (!url) {
        step.status = 'Paste the address first.';
        renderMcp();
        return;
      }
      step.sending = true;
      step.status = 'Finishing sign-in…';
      requestMcp('callback', server.name, { callbackUrl: url });
    };
    input.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter') finish();
    });
    row.appendChild(input);
    row.appendChild(mcpButton(step.sending ? 'Finishing…' : 'Finish sign-in', finish, { primary: true, disabled: step.sending }));
    box.appendChild(row);
    const links = el('div', 'mcp-paste-links');
    const again = el('a', null, 'Open the page again');
    again.href = '#';
    again.addEventListener('click', (ev) => {
      ev.preventDefault();
      vscode.postMessage({ type: 'mcp', action: 'open', url: step.authUrl, redirectUri: step.redirectUri });
    });
    const cancel = el('a', null, 'Cancel');
    cancel.href = '#';
    cancel.addEventListener('click', (ev) => {
      ev.preventDefault();
      mcp.signIn = null;
      stopMcpPoll();
      renderMcp();
    });
    links.appendChild(again);
    links.appendChild(cancel);
    box.appendChild(links);
    if (step.status) box.appendChild(el('div', step.sending ? 'mcp-paste-status' : 'mcp-paste-status mcp-err', step.status));
    return box;
  }

  function showLoginResult(msg) {
    if (!loginCard || !loginCard.input) return;
    if (msg.ok) {
      loginCard.card.replaceChildren(
        el('div', 'login-title', 'Signed in — this account is now active.'),
      );
      setTimeout(dismissLoginPrompt, 6000);
      return;
    }
    loginCard.submit.disabled = false;
    loginCard.input.disabled = false;
    loginCard.input.value = '';
    loginCard.input.focus();
    loginCard.status.textContent = msg.error || 'Sign-in did not complete.';
  }

  /**
   * How many subagents this session has working, beside the shield.
   *
   * Derived from recent activity rather than from a finish event: every Agent
   * dispatch returns "launched successfully" in 0.0s, so counting outstanding
   * tool calls would always show zero. Hidden entirely at zero, so a session
   * that never fans out looks exactly as it did before.
   */
  let currentAgents = [];

  function showAgents(agents) {
    currentAgents = Array.isArray(agents) ? agents : [];
    if (currentAgents.length === 0) {
      agentsChip.hidden = true;
      // Empty it as well as hiding it: rows left behind would reappear the next
      // time the menu opens, listing agents that finished long ago.
      agentsMenu.replaceChildren();
      agentsMenu.hidden = true;
      return;
    }
    agentsChip.hidden = false;
    agentsCount.textContent = String(currentAgents.length);
    agentsChip.title = `${currentAgents.length} subagent${currentAgents.length === 1 ? '' : 's'} working — click to list`;
    if (!agentsMenu.hidden) renderAgentsMenu();
  }

  /**
   * The list behind the chip.
   *
   * Each entry is what the agent was asked to do, taken from its dispatch —
   * that is the only place a description appears, since a subagent's own
   * messages carry just the parent id. Re-rendered while open so agents
   * appearing or finishing are reflected without closing it.
   */
  function renderAgentsMenu() {
    agentsMenu.replaceChildren();
    agentsMenu.appendChild(
      el('div', 'menu-title', `${currentAgents.length} subagent${currentAgents.length === 1 ? '' : 's'} working`),
    );
    for (const agent of currentAgents) {
      const row = el('div', 'agent-item');
      row.appendChild(el('span', 'agents-dot'));
      const desc = el('span', 'agent-desc', agent.description);
      desc.title = agent.description; // the full text when it ellipsizes
      row.appendChild(desc);
      // Only tasks the CLI reported carry an id, and only those can be stopped;
      // showing a dead × on the rest would be worse than showing none.
      if (agent.taskId) {
        const stop = el('button', 'agent-stop', '×');
        stop.title = `Stop: ${agent.description}`;
        stop.setAttribute('aria-label', `Stop ${agent.description}`);
        stop.addEventListener('click', (e) => {
          e.stopPropagation();
          stop.disabled = true;
          row.classList.add('stopping');
          vscode.postMessage({ type: 'stopAgent', taskId: agent.taskId });
        });
        row.appendChild(stop);
      }
      agentsMenu.appendChild(row);
    }
  }

  window.addEventListener('message', (e) => {
    const msg = e.data;
    if (msg.type === 'agents') {
      showAgents(msg.agents);
      return;
    }
    if (msg.type === 'loginPrompt') {
      showLoginPrompt(msg);
      return;
    }
    if (msg.type === 'loginResult') {
      showLoginResult(msg);
      return;
    }
    if (msg.type === 'mcpPanel' || msg.type === 'mcpSignIn' || msg.type === 'mcpError') {
      onMcpMessage(msg);
      return;
    }
    // Must run before any rendering below: the renderer looks paths up in this
    // map, and replay delivers events in the same message that carries it.
    absorbImageUris(msg);
    switch (msg.type) {
      case 'replay': {
        // A widened window re-sends from the top, so clear what is there.
        if (msg.reset) resetThread();
        if (msg.hasEarlier) showLoadEarlier();
        // Suppress per-event auto-scroll while a bulk replay renders; where to
        // land is decided once, at the end.
        pinned = false;
        // Note where the anchor event lands rather than injecting a marker
        // node, which would add a stray gap to the thread's flex layout.
        let anchorIndex = -1;
        for (const persisted of msg.events) {
          if (anchorSeq !== null && persisted.seq === anchorSeq) {
            anchorIndex = threadEl.childElementCount;
          }
          // One malformed event must never blank the whole transcript.
          try {
            renderEvent(persisted.event, persisted.ts);
          } catch (err) {
            console.error('render failed for event', persisted.seq, err);
          }
        }
        firstRenderedSeq = msg.events.length ? msg.events[0].seq : firstRenderedSeq;
        if (msg.info) {
          setRunning(msg.info.status === 'running');
          applyPermissionMode(msg.info.permissionMode);
          currentModel = msg.info.model || '';
          activeModel = msg.info.activeModel || '';
          currentEffort = msg.info.effort || '';
          chatEngine = normEngine(msg.info.engine);
          if (typeof msg.info.imageCount === 'number') conversationImages = msg.info.imageCount;
          setChatAccount(msg.info);
          setEngineAccounts(msg.info);
          renderPill();
        }
        // Nothing at all in this session: say something rather than showing a
        // blank rectangle. Only for a genuinely empty thread, so it cannot
        // appear above a conversation that merely scrolled out of the window.
        if (!msg.hasEarlier) renderEmptyState();
        const anchorEl = anchorIndex >= 0 ? threadEl.children[anchorIndex] : null;
        if (anchorEl) {
          // Land on the message that was at the top before, with the newly
          // loaded history above it.
          anchorEl.scrollIntoView({ block: 'start' });
        } else {
          pinned = true;
          scrollToBottom();
        }
        anchorSeq = null;
        break;
      }
      case 'event':
        renderEvent(msg.event.event, msg.event.ts);
        break;
      case 'thinkingDelta':
        appendThinking(msg.text);
        break;
      case 'delta': {
        settleThinking();
        if (!streamingEl) {
          streamingEl = makePreview();
          threadEl.appendChild(streamingEl);
          previewEls.push(streamingEl);
          setRunning(true);
        }
        // Scrolling and the working-row reorder happen in renderPreviews, on
        // the animation frame, so they run once per frame rather than per chunk.
        appendPreviewText(streamingEl, msg.text);
        break;
      }
      case 'downloadResult':
        settleDownload(msg);
        break;
      case 'attachments':
        renderChips(msg.items ?? []);
        break;
      case 'uploadAck': {
        const up = pendingUploads.get(msg.uploadId);
        if (!up) break;
        const pct = Math.round((msg.received / msg.total) * 100);
        up.pctEl.textContent = `${pct}%`;
        if (msg.received >= msg.total) {
          // Complete: the confirmed chip arrives via the next 'attachments'.
          pendingUploads.delete(msg.uploadId);
          up.chip.remove();
        } else if (up.next < up.chunks.length) {
          const index = up.next++;
          vscode.postMessage({ type: 'uploadChunk', uploadId: msg.uploadId, index, data: up.chunks[index] });
        }
        break;
      }
      case 'pong':
        lastPongAt = Date.now();
        daemonUp = msg.daemon !== false;
        if (typeof msg.indicator === 'boolean') indicatorEnabled = msg.indicator;
        paintConnection();
        break;
      case 'connectionIndicator':
        indicatorEnabled = msg.enabled !== false;
        paintConnection();
        break;
      case 'models':
        modelInfos = msg.models ?? [];
        renderPill(); // display names may only now be known
        if (!modelMenu.hidden) renderModelMenu();
        break;
      case 'accounts':
        accountInfos = msg.accounts ?? [];
        if (!modelMenu.hidden) renderModelMenu();
        break;
      case 'geminiAccounts':
      case 'codexAccounts': {
        const name = msg.type === 'codexAccounts' ? 'codex' : 'gemini';
        engines[name].accounts = Array.isArray(msg.accounts) ? msg.accounts : [];
        if (name === 'codex') noticeCodexSignIn(engines.codex.accounts);
        if (!modelMenu.hidden) renderModelMenu();
        break;
      }
      case 'gemini':
      case 'codex': {
        const engine = engines[msg.type];
        engine.ready = msg.ready === true;
        engine.installed = msg.installed === true || engine.ready;
        engine.quotaLabel = typeof msg.quotaLabel === 'string' ? msg.quotaLabel : '';
        engine.exhausted = msg.exhausted === true;
        engine.models = Array.isArray(msg.models) ? msg.models : [];
        renderPill();
        if (!modelMenu.hidden) renderModelMenu();
        break;
      }
      case 'chatEngine': {
        // The model menu and pill change with the engine or when options change elsewhere.
        const engine = normEngine(msg.engine);
        const nextModel = msg.model || '';
        const nextActive = msg.activeModel || '';
        const nextEffort = msg.effort || '';
        if (engine !== chatEngine || nextModel !== currentModel || nextActive !== activeModel || nextEffort !== currentEffort) {
          chatEngine = engine;
          currentModel = nextModel;
          activeModel = nextActive;
          currentEffort = nextEffort;
          renderPill();
          if (!modelMenu.hidden) renderModelMenu();
        }
        break;
      }
      case 'chatAccount':
        // Moved from elsewhere: the phone, another window, or a limit.
        setChatAccount(msg);
        if (!modelMenu.hidden) renderModelMenu();
        break;
      case 'chatGeminiAccount':
      case 'chatCodexAccount': {
        const name = msg.type === 'chatCodexAccount' ? 'codex' : 'gemini';
        engines[name].chatAccount = typeof msg.account === 'string'
          ? { name: msg.account, dir: msg.accountDir ?? null }
          : null;
        if (!modelMenu.hidden) renderModelMenu();
        break;
      }
      case 'branch':
        renderBranch(msg.name, msg.worktree, msg.path, msg.places);
        break;
    }
  });

  // ---------- composer -----------------------------------------------------------

  function send() {
    const text = inputEl.value.trim();
    if (!text) return;
    // Answered here, not by Claude Code: its /mcp is one line pointing at a terminal.
    if (isMcpCommand(text)) {
      inputEl.value = '';
      autosize();
      openMcpPanel();
      return;
    }
    vscode.postMessage({ type: 'send', text });
    // Optimistic: show the working indicator immediately, before the daemon's
    // status event makes the round trip.
    setRunning(true);
    inputEl.value = '';
    autosize();
  }

  /** One line of whatever the theme's font is, so it is never squeezed to nothing. */
  function oneLine() {
    const style = getComputedStyle(inputEl);
    const line = parseFloat(style.lineHeight);
    if (Number.isFinite(line) && line > 0) return line;
    // 'normal' line-height reports nothing useful; derive it from the font
    // rather than from scrollHeight, which is the height of everything typed
    // and would refuse to shrink at all.
    const font = parseFloat(style.fontSize);
    return Number.isFinite(font) && font > 0 ? Math.round(font * 1.5) : 24;
  }

  function autosize() {
    inputEl.style.height = 'auto';
    let height = inputEl.scrollHeight;
    inputEl.style.height = `${height}px`;

    // Then take back whatever does not fit. Both limits are measured from the
    // page, so there is no fraction to guess wrong on a device I cannot see.
    //
    //  - The composer must end inside the visible area. The browser reveals it
    //    once, when it takes focus, and never again as it grows, so without
    //    this every added line pushed the row beneath the textarea -- send,
    //    model, permission mode -- further past the bottom of the screen.
    //  - The conversation keeps at least as much room as the composer's own
    //    controls occupy, so a long message cannot swallow the thread whole.
    const overflow = composerEl.getBoundingClientRect().bottom - visibleHeight();
    const starved =
      composerRow.getBoundingClientRect().height - messagesEl.getBoundingClientRect().height;
    const give = Math.max(overflow, starved);
    if (give > 0) {
      height = Math.max(oneLine(), height - give);
      inputEl.style.height = `${height}px`;
    }

    // The growing composer shrinks the messages area; keep the conversation
    // pinned to the bottom so the last lines stay visible while typing.
    if (pinned) scrollToBottom();
  }

  // ---------- attachments from this device (browser) --------------------------

  const MAX_UPLOAD = 10 * 1024 * 1024;
  const fileInput = document.createElement('input');
  fileInput.type = 'file';
  fileInput.multiple = true;
  fileInput.hidden = true;
  document.body.appendChild(fileInput);

  const attachMenu = el('div', 'attach-menu');
  attachMenu.hidden = true;
  const ICON_DEVICE =
    '<svg viewBox="0 0 16 16" width="15" height="15" aria-hidden="true"><path fill="currentColor" d="M8 1.5 4.7 4.8l1 1L7.3 4.2V10h1.4V4.2l1.6 1.6 1-1L8 1.5zM3 9v4.5h10V9h-1.4v3.1H4.4V9H3z"/></svg>';
  const ICON_SERVER =
    '<svg viewBox="0 0 16 16" width="15" height="15" aria-hidden="true"><path fill="currentColor" d="M1.5 3.2 2.7 2h3.1l1.2 1.2H14a.5.5 0 0 1 .5.5v9a.5.5 0 0 1-.5.5H2a.5.5 0 0 1-.5-.5V3.2zm1.4.3v8.9h10.2V4.6H6.4L5.2 3.5H2.9z"/></svg>';
  const deviceBtn = el('button', 'menu-item');
  deviceBtn.innerHTML = `${ICON_DEVICE}<span>Upload from this device</span>`;
  const serverBtn = el('button', 'menu-item');
  serverBtn.innerHTML = `${ICON_SERVER}<span>Browse server files</span>`;
  const ICON_PASTE =
    '<svg viewBox="0 0 16 16" width="15" height="15" aria-hidden="true"><path fill="currentColor" d="M6 1.5h4l.5 1H13a.5.5 0 0 1 .5.5v10.5a.5.5 0 0 1-.5.5H3a.5.5 0 0 1-.5-.5V3a.5.5 0 0 1 .5-.5h2.5l.5-1zm.9 1.4-.5 1H4v9.2h8V3.9h-2.4l-.5-1H6.9zM5.5 6.5h5v1.2h-5V6.5zm0 2.6h5v1.2h-5V9.1z"/></svg>';
  const pasteBtn = el('button', 'menu-item');
  pasteBtn.innerHTML = `${ICON_PASTE}<span>Paste from clipboard</span>`;
  attachMenu.appendChild(deviceBtn);
  attachMenu.appendChild(pasteBtn);
  attachMenu.appendChild(serverBtn);
  document.getElementById('composer').appendChild(attachMenu);

  // Mobile long-press paste is unreliable inside webview iframes; this reads
  // the clipboard explicitly via the async API (permission prompt on first use).
  async function pasteFromClipboard() {
    try {
      let attached = false;
      if (navigator.clipboard.read) {
        for (const item of await navigator.clipboard.read()) {
          const imageType = item.types.find((t) => t.startsWith('image/'));
          if (imageType) {
            const blob = await item.getType(imageType);
            const ext = imageType.split('/')[1] || 'png';
            sendFiles([new File([blob], `clipboard.${ext}`, { type: imageType })]);
            attached = true;
          }
        }
      }
      if (!attached && navigator.clipboard.readText) {
        const text = await navigator.clipboard.readText();
        if (text) {
          insertAtCaret(text);
          attached = true;
        }
      }
      if (!attached) {
        vscode.postMessage({ type: 'notify', message: 'Clipboard is empty or unreadable.' });
      }
    } catch {
      vscode.postMessage({
        type: 'notify',
        message: 'Clipboard access was blocked — allow clipboard permission for this site and retry.',
      });
    }
  }

  function hideMenu() {
    attachMenu.hidden = true;
  }

  // Chunked upload with per-chunk acks, so the chip shows real delivery
  // progress. Several chunks travel at once: sent one at a time, each waited a
  // full round trip through the editor connection for its ack, and a 9 MB PDF
  // in 128 KB chunks took ~30 s on a fast line -- round trips, not bandwidth.
  const UPLOAD_CHUNK = 704 * 1024; // base64 chars (~512KB binary) per message
  const UPLOAD_WINDOW = 8; // chunks in flight before waiting for an ack
  const pendingUploads = new Map(); // uploadId -> {name, chunks, chip, pctEl}

  function makeUploadChip(uploadId, name) {
    const chip = el('span', 'chip uploading');
    chip.appendChild(el('span', 'spinner'));
    chip.appendChild(el('span', null, name));
    const pctEl = el('span', 'chip-pct', '0%');
    chip.appendChild(pctEl);
    chipsEl.hidden = false;
    chipsEl.appendChild(chip);
    return { chip, pctEl };
  }

  /**
   * Longest edge an image may have when it is sent to Claude.
   *
   * A single image may be up to 8000x8000, and anything oversized is quietly
   * downscaled -- so one phone screenshot at 1440x2980 is fine. But once a
   * request carries more than twenty images, a stricter per-image limit applies
   * to *every* image in it, including ones resent from earlier turns, and those
   * are rejected rather than downscaled: "an image could not be processed and
   * was removed". A conversation that has been fine for weeks starts failing on
   * the twenty-first screenshot, and takes the previous twenty down with it.
   *
   * 2000px is the documented bound for that case ("resize each image so that
   * neither dimension exceeds 2000 px"). It is also below this model tier's
   * 2576px native limit, so nothing is downscaled twice.
   *
   * Done in the webview because that is the only place it can be: the browser
   * has a canvas, the extension host has no image library.
   */
  const MAX_IMAGE_EDGE = 2000;

  /**
   * Past this many images in one request, the stricter limit applies. Counted
   * across the whole conversation, since every earlier image is resent.
   */
  const MANY_IMAGES = 20;

  /** Images this conversation already holds, as the host last reported it. */
  let conversationImages = 0;

  /**
   * A file ready to send: the original, unless it is an oversized image, in
   * which case a scaled copy of it.
   */
  function prepareFile(file, pendingImages) {
    if (!/^image\/(png|jpe?g|webp)$/i.test(file.type)) return Promise.resolve(file);
    // Below the threshold the API downscales oversized images by itself and
    // keeps the detail it can, so shrinking here would only throw pixels away.
    if (conversationImages + pendingImages <= MANY_IMAGES) return Promise.resolve(file);
    return new Promise((resolve) => {
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => {
        const longest = Math.max(img.naturalWidth, img.naturalHeight);
        if (longest <= MAX_IMAGE_EDGE) {
          URL.revokeObjectURL(url);
          resolve(file);
          return;
        }
        const ratio = MAX_IMAGE_EDGE / longest;
        const canvas = document.createElement('canvas');
        canvas.width = Math.round(img.naturalWidth * ratio);
        canvas.height = Math.round(img.naturalHeight * ratio);
        canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
        URL.revokeObjectURL(url);
        // JPEG regardless of what came in: a screenshot re-encoded as PNG is
        // often larger than the original, which defeats the point.
        canvas.toBlob(
          (blob) => resolve(blob ? new File([blob], file.name, { type: 'image/jpeg' }) : file),
          'image/jpeg',
          0.9,
        );
      };
      img.onerror = () => {
        URL.revokeObjectURL(url);
        resolve(file); // not decodable here; let the host deal with it
      };
      img.src = url;
    });
  }

  function sendFiles(files) {
    const list = [...files];
    // Every image in this batch lands in the same request, so they all count
    // towards the threshold -- including the ones queued after this one.
    const images = list.filter((f) => /^image\//i.test(f.type)).length;
    for (const original of list) {
      void prepareFile(original, images).then((file) => sendOneFile(file));
    }
  }

  function sendOneFile(file) {
    if (file.size > MAX_UPLOAD) {
      vscode.postMessage({
        type: 'notify',
        message: `${file.name} is over 10 MB — too large to upload from the browser`,
      });
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      const base64 = String(reader.result).split(',')[1] || '';
      const chunks = [];
      for (let i = 0; i < base64.length; i += UPLOAD_CHUNK) {
        chunks.push(base64.slice(i, i + UPLOAD_CHUNK));
      }
      if (chunks.length === 0) chunks.push('');
      const uploadId = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
      const ui = makeUploadChip(uploadId, file.name);
      const first = Math.min(UPLOAD_WINDOW, chunks.length);
      pendingUploads.set(uploadId, { name: file.name, chunks, next: first, ...ui });
      vscode.postMessage({
        type: 'uploadBegin',
        uploadId,
        name: file.name,
        mediaType: file.type || 'application/octet-stream',
        chunks: chunks.length,
      });
      // A window of chunks goes at once; each ack lets the next one go.
      for (let index = 0; index < first; index++) {
        vscode.postMessage({ type: 'uploadChunk', uploadId, index, data: chunks[index] });
      }
    };
    reader.readAsDataURL(file);
  }

  fileInput.addEventListener('change', () => {
    sendFiles([...fileInput.files]);
    fileInput.value = '';
  });
  deviceBtn.addEventListener('click', () => {
    hideMenu();
    fileInput.click();
  });
  serverBtn.addEventListener('click', () => {
    hideMenu();
    vscode.postMessage({ type: 'pickAttachment' });
  });
  pasteBtn.addEventListener('click', () => {
    hideMenu();
    void pasteFromClipboard();
  });
  document.addEventListener('click', (e) => {
    if (!attachMenu.hidden && !attachMenu.contains(e.target) && e.target !== attachBtn) hideMenu();
    if (!modelMenu.hidden && !modelMenu.contains(e.target) && !modelPill.contains(e.target)) {
      modelMenu.hidden = true;
    }
    if (!agentsMenu.hidden && !agentsMenu.contains(e.target) && !agentsChip.contains(e.target)) {
      agentsMenu.hidden = true;
    }
    if (!promptMenu.hidden && !promptMenu.contains(e.target) && !promptBar.contains(e.target)) {
      promptMenu.hidden = true;
    }
    if (!branchMenu.hidden && !branchMenu.contains(e.target) && !branchChip.contains(e.target)) {
      branchMenu.hidden = true;
    }
  });

  // Paste an image/file straight into the input.
  // Read clipboardData.types first, before anything touches .files or .items.
  //
  // Found by measurement on the phone, not by reading Firefox: with the paste
  // handler below on its own, Gboard's picture never arrived (0 of 2 tries on
  // Firefox 158, Android). With a logging build that happened to read .types
  // first, it arrived every time (2 of 2), and with nothing added but this one
  // read, it arrived again. Why the order matters inside Firefox is not
  // established -- reading .files first evidently sends its lazily-filled
  // clipboard data down a path that loses the keyboard's picture. Kept in
  // exactly the form that was tested: a capture listener on the document, so
  // it runs before any paste handler.
  document.addEventListener('paste', (e) => {
    void (e.clipboardData && [...e.clipboardData.types]);
  }, true);
  inputEl.addEventListener('paste', (e) => {
    const data = e.clipboardData;
    let files = [...(data?.files || [])];
    // An image the keyboard inserted can arrive as a file item without being
    // listed in .files; take it from the items too.
    if (!files.length && data?.items) {
      files = [...data.items]
        .filter((item) => item.kind === 'file')
        .map((item) => item.getAsFile())
        .filter(Boolean);
    }
    if (files.length) {
      e.preventDefault();
      sendFiles(files);
      return;
    }
    // Anything else is never cancelled -- text included. On release Firefox the
    // keyboard's picture arrives as a paste whose clipboardData is whatever text
    // happens to be on the system clipboard, and the picture is the paste's
    // default action. Measured on a phone: this handler saw 72 characters of
    // text/plain, cancelled the paste to insert them "as plain text", and the
    // cancellation took the picture with it. So the editor does the inserting,
    // and formatting is stripped afterwards (flattenPaste) instead of up front.
  });
  // Drag & drop anywhere onto the chat.
  document.body.addEventListener('dragover', (e) => e.preventDefault());
  document.body.addEventListener('drop', (e) => {
    e.preventDefault();
    const files = [...(e.dataTransfer?.files || [])];
    if (files.length) sendFiles(files);
  });

  sendBtn.addEventListener('click', send);
  attachBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    modelMenu.hidden = true; // one popover at a time — both share a position
    attachMenu.hidden = !attachMenu.hidden;
  });
  ringBtn.addEventListener('click', () => {
    vscode.postMessage({ type: 'compact' });
  });
  modelPill.addEventListener('click', (e) => {
    e.stopPropagation();
    hideMenu(); // one popover at a time — both share a position
    if (modelMenu.hidden) renderModelMenu();
    modelMenu.hidden = !modelMenu.hidden;
  });
  permToggle.addEventListener('click', () => {
    bypass = !bypass;
    permToggle.classList.toggle('active', bypass);
    vscode.postMessage({
      type: 'setPermissionMode',
      mode: bypass ? 'bypassPermissions' : 'default',
    });
  });
  inputEl.addEventListener('input', autosize);
  /**
   * Where Enter goes depends on the keyboard you have.
   *
   * On a desktop keyboard Enter sends and Shift+Enter makes a new line — the
   * usual chat bargain. On a phone that bargain is a trap: the soft keyboard's
   * Return is the only way to break a line, Shift is buried behind a modifier
   * layer, and a stray Return fires off a half-written message. So on a touch
   * keyboard Enter makes a new line and the send button (or a hardware
   * Cmd/Ctrl+Enter) sends.
   *
   * `pointer: coarse` is the ask-the-browser version of "is this a phone" —
   * finger-sized pointer, hence an on-screen keyboard. Anything we cannot ask
   * (no matchMedia) is treated as a desktop, which is the behaviour that was
   * already there.
   */
  const touchKeyboard = (() => {
    try {
      return window.matchMedia('(pointer: coarse)').matches;
    } catch {
      return false;
    }
  })();

  inputEl.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    // Mid-composition Enter picks an IME candidate; it is not a send. Android
    // reports that as keyCode 229 rather than setting isComposing.
    if (e.isComposing || e.keyCode === 229) return;
    // A hardware modifier is unambiguous: send, on any device.
    if (e.metaKey || e.ctrlKey) {
      e.preventDefault();
      send();
      return;
    }
    if (e.shiftKey || touchKeyboard) return; // new line
    e.preventDefault();
    send();
  });

  // ---------- swipe between tabs (touch) --------------------------------------

  // The webview is an iframe and cannot switch VS Code tabs itself, so the
  // gesture is detected here and the host runs the editor command.
  const SWIPE_MIN_X = 60;      // px before it counts as intent
  const SWIPE_MAX_MS = 600;    // slower than this is a scroll, not a swipe
  let touch = null;

  /** True when the gesture began inside something that scrolls sideways. */
  function startedInScroller(target) {
    for (let node = target; node && node !== document.body; node = node.parentElement) {
      if (node.scrollWidth > node.clientWidth + 4) return true;
    }
    return false;
  }

  /**
   * True while something is laid over the transcript.
   *
   * This gesture belongs to the transcript, and an overlay covers it. The
   * lightbox turns its pages on the very same movement, so one drag across a
   * picture was stepping to the next picture *and* switching the editor tab
   * underneath it.
   *
   * The lightbox calling preventDefault() does not help and was never going to:
   * that stops the browser scrolling, not a listener on the document. Nor would
   * stopPropagation() there be right -- it would mean every overlay had to
   * remember to defend itself against this one. The gesture that has to know it
   * is covered is this one.
   */
  function overlayOpen() {
    return document.querySelector('.lightbox') !== null;
  }

  document.addEventListener('touchstart', (e) => {
    if (e.touches.length !== 1) {
      touch = null; // pinch/zoom is never a tab switch
      return;
    }
    const t = e.touches[0];
    touch = overlayOpen() || startedInScroller(e.target)
      ? null
      : { x: t.clientX, y: t.clientY, at: Date.now() };
  }, { passive: true });

  document.addEventListener('touchend', (e) => {
    const start = touch;
    touch = null;
    if (!start) return;
    const t = e.changedTouches && e.changedTouches[0];
    if (!t) return;
    const dx = t.clientX - start.x;
    const dy = t.clientY - start.y;
    if (Date.now() - start.at > SWIPE_MAX_MS) return;
    // Must be decisively horizontal, or every diagonal scroll flips a tab.
    if (Math.abs(dx) < SWIPE_MIN_X || Math.abs(dx) < Math.abs(dy) * 2) return;
    // Selecting text drags horizontally too; that is not a swipe.
    const selection = window.getSelection();
    if (selection && String(selection).length > 0) return;
    vscode.postMessage({ type: 'switchTab', direction: dx < 0 ? 'next' : 'previous' });
  }, { passive: true });

  // ---------- connection health ----------------------------------------------

  // Two hops can break: browser -> code-server (the flaky one on mobile) and
  // extension host -> daemon. If the first breaks the webview receives nothing
  // at all, so the host cannot tell us — we have to probe. A round-trip ping
  // whose reply carries the daemon's state covers both hops in one message.
  const PING_MS = 3000;
  const STALE_MS = 8000; // ~2 missed replies before we claim anything
  let lastPongAt = Date.now();
  let daemonUp = true;
  let indicatorEnabled = true;
  let pingTimer = null;

  const veil = el('div', 'offline-veil');
  veil.hidden = true;
  document.body.appendChild(veil);

  function paintConnection() {
    // Silence beats a false alarm: while the tab is hidden, timers are
    // throttled and replies queue up, so staleness there means nothing.
    const hidden = document.visibilityState === 'hidden';
    const stale = !hidden && Date.now() - lastPongAt > STALE_MS;
    const offline = navigator.onLine === false;
    veil.hidden = !indicatorEnabled || !(stale || offline || !daemonUp);
  }

  function ping() {
    vscode.postMessage({ type: 'ping' });
    paintConnection();
  }

  function startHeartbeat() {
    if (pingTimer) return;
    pingTimer = setInterval(ping, PING_MS);
    ping();
  }

  // A tab returning to the foreground has not been talking to anyone; give it
  // a fresh window before judging, or every unlock would flash the border.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      lastPongAt = Date.now();
      ping();
    } else {
      paintConnection();
    }
  });
  // The browser's own view of the link: instant, and worth reacting to even
  // though it reports the interface rather than reachability.
  window.addEventListener('offline', paintConnection);
  window.addEventListener('online', () => {
    lastPongAt = Date.now();
    ping();
  });

  vscode.postMessage({ type: 'ready' });
  startHeartbeat();
})();
