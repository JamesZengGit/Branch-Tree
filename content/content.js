// Content script injected into ChatGPT, Claude and Grok. It reads the visible
// conversation, streams snapshots to the background worker, and services
// requests from the side panel: scroll-to-message and insert-into-composer.
//
// Site DOM changes over time, so each adapter tries several selector
// strategies. If none work we report an empty snapshot rather than junk.

(() => {
  'use strict';

  if (window.__branchboardLoaded) return;
  window.__branchboardLoaded = true;

  const normalize = (t) => (t || '').replace(/\s+/g, ' ').trim();

  function visible(el) {
    if (!el) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  }

  // -------------------------------------------------------------------------
  // Assistant text extraction
  //
  // Assistant message containers also hold meta widgets that are not part of
  // the reply: extended-thinking blocks ("Thought process", "Pondered … for
  // 12s"), web-search and tool-use collapsibles. Reading raw innerText would
  // capture the whole thought process with the message. We hide those blocks
  // for a moment (innerText respects display:none), read, then restore —
  // style changes don't retrigger our childList/characterData observer.
  // -------------------------------------------------------------------------

  const META_BLOCK_SELECTOR =
    '[data-testid*="thinking" i], [class*="thinking" i], [class*="thought" i]';

  // Header labels of thinking/tool collapsibles: "Thought process",
  // "Thought for 8s", Claude's whimsical past-tense verbs, "Searched the web".
  const META_BUTTON_RE =
    /^(?:thought|thinking|reasoned|pondered|deliberated|mulled|weighed|considered|analyzed|examined|evaluated|explored|investigated|probed|puzzled|pored|scrutinized|dissected|strategized|synthesized|crafted|devised|searched|searching|browsed|fetched|ran|used)\b/i;

  function metaBlocksIn(el) {
    const targets = new Set(el.querySelectorAll(META_BLOCK_SELECTOR));
    for (const btn of el.querySelectorAll('button')) {
      const label = normalize(btn.textContent);
      const isCollapsible = btn.hasAttribute('aria-expanded');
      const looksMeta =
        META_BUTTON_RE.test(label) || /\bfor \d+\s*(?:s|sec|seconds|m|min|minutes)\b/i.test(label);
      if (!(isCollapsible && looksMeta) && !/thought process/i.test(label)) continue;
      // The collapsible container (header + content) is the top-level block
      // of the message that holds this button.
      let box = btn;
      while (box.parentElement && box.parentElement !== el) box = box.parentElement;
      targets.add(box === el ? btn : box);
    }
    targets.delete(el);
    return targets;
  }

  function readTextHiding(el, targets) {
    const hidden = [];
    for (const t of targets) {
      hidden.push([t, t.style.display]);
      t.style.display = 'none';
    }
    const text = el.innerText;
    for (const [t, prev] of hidden) t.style.display = prev;
    return text;
  }

  function assistantText(el) {
    const targets = metaBlocksIn(el);
    if (targets.size === 0) return el.innerText;
    let text = readTextHiding(el, targets);
    // Safety: if stripping swallowed the whole reply (unexpected nesting),
    // fall back to hiding only the header buttons themselves.
    if (!normalize(text) && normalize(el.innerText)) {
      text = readTextHiding(el, new Set([...el.querySelectorAll('button[aria-expanded]')]));
    }
    return text;
  }

  // -------------------------------------------------------------------------
  // Adapters
  // -------------------------------------------------------------------------

  const chatgptAdapter = {
    platform: 'chatgpt',
    getMessages() {
      const els = document.querySelectorAll('[data-message-author-role]');
      const out = [];
      for (const el of els) {
        const role = el.getAttribute('data-message-author-role');
        if (role !== 'user' && role !== 'assistant') continue;
        const text = (role === 'assistant' ? assistantText(el) : el.innerText).trim();
        if (text) out.push({ role, text, el });
      }
      return out;
    },
    getComposer() {
      return (
        document.querySelector('#prompt-textarea') ||
        document.querySelector('form textarea') ||
        document.querySelector('form div[contenteditable="true"]')
      );
    },
  };

  const CLAUDE_BODY_SELECTOR =
    '.font-claude-message, .font-claude-response, [data-testid="assistant-message"]';

  const claudeAdapter = {
    platform: 'claude',
    getMessages() {
      const out = [];
      for (const el of document.querySelectorAll('[data-testid="user-message"]')) {
        out.push({ role: 'user', text: el.innerText.trim(), el });
      }

      // Assistant turns: anchor on the [data-is-streaming] wrapper — a stable
      // structural attribute — rather than styling classes. The reply body is
      // a dedicated element inside the turn; thinking blocks and their
      // generated summary lines are siblings of it and get excluded for free.
      let turns = [...document.querySelectorAll('[data-is-streaming]')];
      if (turns.length === 0) {
        // Older/alternate layout: match bodies directly, outermost only.
        const els = [...document.querySelectorAll(CLAUDE_BODY_SELECTOR)];
        turns = els.filter((el) => !els.some((o) => o !== el && o.contains(el)));
      }
      for (const turn of turns) {
        let bodies = [...turn.querySelectorAll(CLAUDE_BODY_SELECTOR)].filter(
          (b) => !b.closest(META_BLOCK_SELECTOR)
        );
        // Innermost matches only — class and testid selectors can nest.
        bodies = bodies.filter((b) => !bodies.some((o) => o !== b && b.contains(o)));
        const text = bodies.length
          ? bodies.map((b) => assistantText(b)).join('\n').trim()
          : assistantText(turn).trim();
        if (text) out.push({ role: 'assistant', text, el: turn });
      }

      // Interleave by document order.
      out.sort((a, b) =>
        a.el.compareDocumentPosition(b.el) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1
      );
      return out.filter((m) => m.text);
    },
    isBusy() {
      // Claude marks the turn itself while the reply is being generated.
      return !!document.querySelector('[data-is-streaming="true"]');
    },
    getComposer() {
      const candidates = document.querySelectorAll(
        '[data-testid="chat-input"], div[contenteditable="true"].ProseMirror, fieldset div[contenteditable="true"], form div[contenteditable="true"]'
      );
      for (const el of candidates) if (visible(el)) return el;
      return null;
    },
  };

  const grokAdapter = {
    platform: 'grok',
    getMessages() {
      const bubbles = document.querySelectorAll('.message-bubble, [class*="message-bubble"]');
      const out = [];
      for (const el of bubbles) {
        // Grok right-aligns user bubbles; treat right-aligned rows as user.
        const row = el.closest('[class*="items-end"], [class*="justify-end"]');
        const role = row ? 'user' : 'assistant';
        const text = (role === 'assistant' ? assistantText(el) : el.innerText).trim();
        if (text) out.push({ role, text, el });
      }
      return out;
    },
    getComposer() {
      const candidates = document.querySelectorAll(
        'form textarea, textarea[placeholder], div[contenteditable="true"]'
      );
      for (const el of candidates) if (visible(el)) return el;
      return null;
    },
  };

  function pickAdapter() {
    const host = location.hostname;
    // Test harness (test/e2e.mjs): mock pages declare their platform in a
    // meta tag. Production manifests never inject on localhost.
    if (host === 'localhost' || host === '127.0.0.1') {
      const mock = document.querySelector('meta[name="branchboard-platform"]')?.content;
      if (mock === 'claude') return claudeAdapter;
      if (mock === 'grok') return grokAdapter;
      return chatgptAdapter;
    }
    if (host === 'chatgpt.com' || host.endsWith('openai.com')) return chatgptAdapter;
    if (host === 'claude.ai') return claudeAdapter;
    return grokAdapter; // grok.com and x.com/i/grok
  }

  const adapter = pickAdapter();

  // -------------------------------------------------------------------------
  // Snapshotting
  //
  // Two guards keep transient page states out of the tree:
  //  1. Placeholder filter — "Thinking" / "Searching the web…" indicators the
  //     sites render in an assistant slot are status text, not messages
  //     (mirror of TRANSIENT_RE in lib/tree.js; content scripts can't import).
  //  2. Stability gate — a snapshot is only sent after the exact same content
  //     has been observed twice ~700ms apart, and never while a reply is being
  //     generated. Switching branches re-renders the thread over several
  //     frames; a mid-transition capture attaches messages at the wrong depth.
  // -------------------------------------------------------------------------

  const TRANSIENT_RE =
    /^(?:thinking(?: longer[^\n.…]{0,40})?|thought for [^\n.…]{0,40}|reasoning|analyzing|searching(?: the web)?|browsing|researching|working|generating|drafting|reading)[.…\s]*$/i;

  const isTransientText = (text) => {
    const t = normalize(text);
    return t.length < 80 && TRANSIENT_RE.test(t);
  };

  const STOP_BUTTON_SELECTOR = [
    '[data-testid="stop-button"]', // ChatGPT
    'button[aria-label^="Stop"]', // Claude "Stop response" & variants
    'button[aria-label*="Stop generating"]',
    'button[aria-label*="Stop streaming"]',
  ].join(', ');

  const isGenerating = () =>
    !!document.querySelector(STOP_BUTTON_SELECTOR) || !!(adapter.isBusy && adapter.isBusy());

  // ChatGPT threads strictly alternate user → assistant. An open
  // "edit message" box replaces the user turn in the DOM, so a capture taken
  // then shows an invalid sequence (assistant after assistant, or starting
  // with assistant) and would attach the reply at the wrong depth.
  function threadInEditMode(messages) {
    if (adapter.platform !== 'chatgpt') return false;
    if (messages.some((m, i) => m.role !== (i % 2 === 0 ? 'user' : 'assistant'))) return true;
    // Edit box is a textarea inside the thread (the composer is not).
    for (const ta of document.querySelectorAll('main textarea')) {
      if (ta.closest('[data-message-author-role], article')) return true;
    }
    return false;
  }

  let lastSentHash = '';
  let candidateHash = null;
  let generatingDefers = 0;

  function snapshotHash(messages) {
    return messages.map((m) => m.role + '\x01' + normalize(m.text)).join('\x02');
  }

  function resetSnapshotGate() {
    lastSentHash = '';
    candidateHash = null;
    generatingDefers = 0;
  }

  function takeSnapshot() {
    // While a reply is streaming/thinking, wait — the final text arrives in
    // one clean snapshot when generation ends. Capped so a misdetected stop
    // button can't silence us forever (the stability gate still applies).
    if (isGenerating() && generatingDefers < 30) {
      generatingDefers++;
      setTimeout(takeSnapshot, 1000);
      return;
    }
    generatingDefers = 0;

    let messages;
    try {
      messages = adapter.getMessages();
    } catch {
      messages = [];
    }
    messages = messages.filter((m) => !(m.role === 'assistant' && isTransientText(m.text)));
    if (messages.length === 0) return;

    // Editing state: skip — the observer fires again when the box closes.
    if (threadInEditMode(messages)) return;

    const hash = location.pathname + '\x03' + snapshotHash(messages);
    if (hash === lastSentHash) return;
    if (hash !== candidateHash) {
      // First sighting of this state — re-check shortly; send only if stable.
      candidateHash = hash;
      setTimeout(takeSnapshot, 700);
      return;
    }
    lastSentHash = hash;

    chrome.runtime
      .sendMessage({
        type: 'SNAPSHOT',
        platform: adapter.platform,
        convKey: location.pathname,
        url: location.href,
        title: document.title.replace(/ [-—|] (ChatGPT|Claude|Grok).*$/i, '').trim(),
        messages: messages.map(({ role, text }) => ({ role, text })),
      })
      .catch(() => {}); // background asleep/unloaded — next snapshot will retry
  }

  let debounceTimer = null;
  function scheduleSnapshot() {
    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(takeSnapshot, 900);
  }

  const observer = new MutationObserver(scheduleSnapshot);
  observer.observe(document.body, { childList: true, subtree: true, characterData: true });

  // SPA navigation (new chat, switching conversations) doesn't reload the page.
  let lastPath = location.pathname;
  setInterval(() => {
    if (location.pathname !== lastPath) {
      lastPath = location.pathname;
      resetSnapshotGate();
      scheduleSnapshot();
    }
  }, 1200);

  setTimeout(takeSnapshot, 1500);

  // -------------------------------------------------------------------------
  // Locate a message on the page
  // -------------------------------------------------------------------------

  const HIGHLIGHT_CSS = `
    .branchboard-highlight {
      outline: 3px solid #10a37f !important;
      outline-offset: 4px;
      border-radius: 8px;
      transition: outline-color 0.4s ease;
    }`;

  function ensureStyle() {
    if (document.getElementById('branchboard-style')) return;
    const style = document.createElement('style');
    style.id = 'branchboard-style';
    style.textContent = HIGHLIGHT_CSS;
    document.head.appendChild(style);
  }

  function locateMessage(text) {
    const needle = normalize(text).slice(0, 120).toLowerCase();
    if (!needle) return { ok: false, error: 'Empty message' };

    let messages;
    try {
      messages = adapter.getMessages();
    } catch {
      messages = [];
    }
    const target = messages.find((m) =>
      normalize(m.text).toLowerCase().includes(needle)
    );
    if (!target) {
      return {
        ok: false,
        error:
          'Message not visible on this page — it may be on a different branch. ' +
          'Use the branch arrows on the site to switch branches, then try again.',
      };
    }

    ensureStyle();
    target.el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    target.el.classList.add('branchboard-highlight');
    setTimeout(() => target.el.classList.remove('branchboard-highlight'), 3500);
    return { ok: true };
  }

  // -------------------------------------------------------------------------
  // Insert a prompt into the composer (never auto-sends)
  // -------------------------------------------------------------------------

  function insertPrompt(text) {
    const composer = adapter.getComposer();
    if (!composer) {
      return { ok: false, error: 'Could not find the message box on this page.' };
    }
    composer.focus();

    if (composer.tagName === 'TEXTAREA') {
      const setter = Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype,
        'value'
      ).set;
      const existing = composer.value ? composer.value + '\n\n' : '';
      setter.call(composer, existing + text);
      composer.dispatchEvent(new Event('input', { bubbles: true }));
    } else {
      // contenteditable (ProseMirror on ChatGPT/Claude)
      const sel = window.getSelection();
      sel.selectAllChildren(composer);
      sel.collapseToEnd();
      document.execCommand('insertText', false, text);
    }
    composer.scrollIntoView({ behavior: 'smooth', block: 'center' });
    return { ok: true };
  }

  // -------------------------------------------------------------------------
  // Message handling
  // -------------------------------------------------------------------------

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    try {
      if (msg.type === 'LOCATE_MESSAGE') sendResponse(locateMessage(msg.text));
      else if (msg.type === 'INSERT_PROMPT') sendResponse(insertPrompt(msg.text));
      else if (msg.type === 'PING') sendResponse({ ok: true, platform: adapter.platform });
    } catch (e) {
      sendResponse({ ok: false, error: e.message });
    }
    return false;
  });

  // Capture diagnostics. In DevTools, select the "Branchboard" context in the
  // console dropdown, then run: __branchboardDebug()
  window.__branchboardDebug = () => {
    let messages = [];
    let error = null;
    try {
      messages = adapter.getMessages();
    } catch (e) {
      error = e.message;
    }
    console.table(
      messages.map((m, i) => ({
        i,
        role: m.role,
        chars: m.text.length,
        preview: normalize(m.text).slice(0, 90),
      }))
    );
    const info = {
      platform: adapter.platform,
      captured: messages.length,
      generating: isGenerating(),
      composerFound: !!adapter.getComposer(),
      error,
    };
    console.log(info);
    return info;
  };
})();
