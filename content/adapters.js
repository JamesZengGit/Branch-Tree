// Site adapters for ChatGPT, Claude and Grok (ported from dev0's content.js).
// Each adapter reads the visible conversation, finds the composer, and — new
// for the vision build — locates the site's own `<  n/m  >` branch arrows on a
// given turn so BranchTree can switch branches by clicking what the user
// could click themselves.
//
// Site DOM changes over time, so everything tries several selector strategies
// and reports nothing rather than junk.

(() => {
  'use strict';
  const BT = (globalThis.BranchTree = globalThis.BranchTree || {});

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
    if (!normalize(text) && normalize(el.innerText)) {
      text = readTextHiding(el, new Set([...el.querySelectorAll('button[aria-expanded]')]));
    }
    return text;
  }

  // -------------------------------------------------------------------------
  // Branch arrows (`<  n/m  >`)
  //
  // The sites render version arrows on turns that have siblings: two buttons
  // around a "2/3" counter. We search the turn container generically — a
  // childless element whose text is `n/m`, then the nearest buttons before and
  // after it — with aria-labels as a second signal. This works on ChatGPT's
  // "Previous response"/"Next response" buttons and survives class churn.
  // -------------------------------------------------------------------------

  const COUNTER_RE = /^\s*(\d+)\s*\/\s*(\d+)\s*$/;
  const PREV_LABEL_RE = /\b(prev(ious)?|back)\b/i;
  const NEXT_LABEL_RE = /\bnext\b/i;

  function turnContainerOf(el) {
    // The element that holds both the message and its action bar. <article>
    // on ChatGPT; otherwise walk up a few levels and take the widest sensible
    // wrapper that still belongs to a single turn.
    return el.closest('article, [data-testid^="conversation-turn"]') || el.parentElement || el;
  }

  /**
   * The sites render action bars lazily — on ChatGPT a user turn's bar (which
   * holds the version arrows after an edit) is only mounted on hover. Firing
   * synthetic hover events makes React mount it; the caller should wait a
   * beat before searching.
   */
  function hoverTurn(el) {
    const turn = turnContainerOf(el);
    for (const type of ['pointerover', 'pointerenter', 'mouseover', 'mouseenter']) {
      turn.dispatchEvent(new MouseEvent(type, { bubbles: true }));
    }
  }

  function counterValue(group) {
    for (const cand of group.querySelectorAll('span, div')) {
      if (cand.children.length > 0) continue;
      const m = COUNTER_RE.exec(cand.textContent || '');
      if (m) return { index: Number(m[1]), total: Number(m[2]) };
    }
    return { index: NaN, total: NaN };
  }

  // No visibility requirements anywhere below: hover-hidden bars can be
  // zero-sized or display:none until the user (or hoverTurn) mouses over
  // them, and clicking a hidden button still fires its handler.
  function findBranchControls(turnEl) {
    if (!turnEl) return null;

    // Strategy 0: ChatGPT's stable, language-independent test ids.
    {
      const prev = turnEl.querySelector('button[data-testid="previous-turn-action-button"]');
      const next = turnEl.querySelector('button[data-testid="next-turn-action-button"]');
      if (prev && next) {
        const group = prev.closest('div')?.parentElement || turnEl;
        return { prev, next, ...counterValue(group) };
      }
    }

    // Strategy 1: an `n/m` counter with buttons around it — works in any UI
    // language. Prefer counters *outside* the message body (arrows live in
    // the action bar, and message text could contain "1/2" itself).
    const messageBody = turnEl.querySelector('[data-message-author-role]');
    const candidates = [...turnEl.querySelectorAll('span, div')].filter(
      (c) => c.children.length === 0 && COUNTER_RE.test(c.textContent || '')
    );
    candidates.sort((a, b) => {
      const aIn = messageBody && messageBody.contains(a) ? 1 : 0;
      const bIn = messageBody && messageBody.contains(b) ? 1 : 0;
      return aIn - bIn; // outside-the-body counters first
    });
    for (const cand of candidates) {
      const m = COUNTER_RE.exec(cand.textContent || '');
      // Find the closest ancestor that contains at least two buttons — that's
      // the arrow group.
      let group = cand.parentElement;
      for (let hops = 0; group && hops < 6; hops++, group = group.parentElement) {
        const buttons = [...group.querySelectorAll('button')];
        if (buttons.length >= 2) {
          let prev = buttons.find((b) => PREV_LABEL_RE.test(b.getAttribute('aria-label') || ''));
          let next = buttons.find((b) => NEXT_LABEL_RE.test(b.getAttribute('aria-label') || ''));
          if (!prev || !next) {
            // Positional fallback: last button before the counter, first after.
            const pos = cand.compareDocumentPosition.bind(cand);
            const before = buttons.filter((b) => pos(b) & Node.DOCUMENT_POSITION_PRECEDING);
            const after = buttons.filter((b) => pos(b) & Node.DOCUMENT_POSITION_FOLLOWING);
            prev = prev || before[before.length - 1];
            next = next || after[0];
          }
          if (prev && next && prev !== next) {
            return { prev, next, index: Number(m[1]), total: Number(m[2]) };
          }
        }
      }
    }

    // Strategy 2: English aria-labels without a readable counter (last resort).
    const prev = turnEl.querySelector(
      'button[aria-label*="revious response" i], button[aria-label*="revious version" i]'
    );
    const next = turnEl.querySelector(
      'button[aria-label*="ext response" i], button[aria-label*="ext version" i]'
    );
    if (prev && next) return { prev, next, index: NaN, total: NaN };
    return null;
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
    getBranchControls(messageEl) {
      return findBranchControls(turnContainerOf(messageEl));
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
      // structural attribute — rather than styling classes.
      let turns = [...document.querySelectorAll('[data-is-streaming]')];
      if (turns.length === 0) {
        const els = [...document.querySelectorAll(CLAUDE_BODY_SELECTOR)];
        turns = els.filter((el) => !els.some((o) => o !== el && o.contains(el)));
      }
      for (const turn of turns) {
        let bodies = [...turn.querySelectorAll(CLAUDE_BODY_SELECTOR)].filter(
          (b) => !b.closest(META_BLOCK_SELECTOR)
        );
        bodies = bodies.filter((b) => !bodies.some((o) => o !== b && b.contains(o)));
        const text = bodies.length
          ? bodies.map((b) => assistantText(b)).join('\n').trim()
          : assistantText(turn).trim();
        if (text) out.push({ role: 'assistant', text, el: turn });
      }
      out.sort((a, b) =>
        a.el.compareDocumentPosition(b.el) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1
      );
      return out.filter((m) => m.text);
    },
    isBusy() {
      return !!document.querySelector('[data-is-streaming="true"]');
    },
    getComposer() {
      const candidates = document.querySelectorAll(
        '[data-testid="chat-input"], div[contenteditable="true"].ProseMirror, fieldset div[contenteditable="true"], form div[contenteditable="true"]'
      );
      for (const el of candidates) if (visible(el)) return el;
      return null;
    },
    getBranchControls(messageEl) {
      // Claude's arrows sit in the turn's footer, next to a "2 / 2" counter.
      return (
        findBranchControls(turnContainerOf(messageEl)) ||
        findBranchControls(messageEl.parentElement?.parentElement || messageEl)
      );
    },
  };

  const grokAdapter = {
    platform: 'grok',
    getMessages() {
      const bubbles = document.querySelectorAll('.message-bubble, [class*="message-bubble"]');
      const out = [];
      for (const el of bubbles) {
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
    getBranchControls(messageEl) {
      return findBranchControls(turnContainerOf(messageEl));
    },
  };

  function pickAdapter() {
    const host = location.hostname;
    // Test harness: mock pages declare their platform in a meta tag.
    // Production manifests never inject on localhost.
    if (host === 'localhost' || host === '127.0.0.1') {
      const mock =
        document.querySelector('meta[name="branchtree-platform"]')?.content ||
        document.querySelector('meta[name="branchboard-platform"]')?.content;
      if (mock === 'claude') return claudeAdapter;
      if (mock === 'grok') return grokAdapter;
      return chatgptAdapter;
    }
    if (host === 'chatgpt.com' || host.endsWith('openai.com')) return chatgptAdapter;
    if (host === 'claude.ai') return claudeAdapter;
    return grokAdapter; // grok.com and x.com/i/grok
  }

  // -------------------------------------------------------------------------
  // Page-wide status helpers shared by the snapshotter and the navigator
  // -------------------------------------------------------------------------

  const STOP_BUTTON_SELECTOR = [
    '[data-testid="stop-button"]', // ChatGPT
    'button[aria-label^="Stop"]', // Claude "Stop response" & variants
    'button[aria-label*="Stop generating"]',
    'button[aria-label*="Stop streaming"]',
  ].join(', ');

  function isGenerating(adapter) {
    return (
      !!document.querySelector(STOP_BUTTON_SELECTOR) || !!(adapter.isBusy && adapter.isBusy())
    );
  }

  function composerText(composer) {
    if (!composer) return '';
    if (composer.tagName === 'TEXTAREA') return composer.value || '';
    return composer.innerText || '';
  }

  BT.adapters = { pickAdapter, isGenerating, composerText, findBranchControls, hoverTurn, normalize };
})();
