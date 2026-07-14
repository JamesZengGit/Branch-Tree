// On-page branch switching. Given a target node in the stored tree, walk the
// visible thread from the top; at the first place where the page shows a
// different sibling than the target path, click the site's own `<  n/m  >`
// arrows on that turn until the right sibling is showing, wait for the page
// to settle, and repeat deeper until the whole path is on screen. Then scroll
// to the target message and flash it.
//
// Navigation is nothing but automated clicks of controls the user could click
// themselves — nothing is typed, sent, or transmitted anywhere.

(() => {
  'use strict';
  const BT = (globalThis.BranchTree = globalThis.BranchTree || {});

  const normalize = (t) => (t || '').replace(/\s+/g, ' ').trim();
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  const TOTAL_DEADLINE_MS = 30000;
  const SETTLE_TIMEOUT_MS = 6000;

  let navToken = 0; // bumping it cancels an in-flight navigation
  const isNavigating = () => navState.active;
  const navState = { active: false };

  /** Same message? Tolerates meta-stripping variance on assistant turns. */
  function sameMessage(node, msg) {
    if (!node || !msg || node.role !== msg.role) return false;
    const a = normalize(node.text);
    const b = normalize(msg.text);
    if (a === b) return true;
    if (node.role !== 'assistant') return false;
    if (Math.min(a.length, b.length) < 24) return false;
    return a.endsWith(b) || b.endsWith(a);
  }

  /** Index of the first message where the page diverges from the path. */
  function divergenceIndex(path, msgs) {
    for (let i = 0; i < path.length; i++) {
      if (i >= msgs.length || !sameMessage(path[i], msgs[i])) return i;
    }
    return path.length; // page shows the whole path
  }

  const isDisabled = (btn) =>
    !btn || btn.disabled || btn.getAttribute('aria-disabled') === 'true';

  /**
   * Get the branch arrows for a turn, hovering it first: the sites mount a
   * turn's action bar (which holds the arrows) lazily on hover, so a plain
   * query can come up empty on a bar the user could plainly summon.
   */
  async function controlsFor(adapter, messageEl) {
    let controls = adapter.getBranchControls(messageEl);
    if (controls) return controls;
    BT.adapters.hoverTurn(messageEl);
    await sleep(350); // let the framework mount the bar
    return adapter.getBranchControls(messageEl);
  }

  // ---------------------------------------------------------------------------
  // Highlight (injected into the page, not the shadow root — it must style
  // the site's own message elements)
  // ---------------------------------------------------------------------------

  function ensureHighlightStyle() {
    if (document.getElementById('branchtree-page-style')) return;
    const style = document.createElement('style');
    style.id = 'branchtree-page-style';
    style.textContent = `
      .branchtree-highlight {
        outline: 3px solid #10a37f !important;
        outline-offset: 4px;
        border-radius: 8px;
        transition: outline-color 0.4s ease;
      }`;
    document.head.appendChild(style);
  }

  function flashMessage(el) {
    ensureHighlightStyle();
    el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    el.classList.add('branchtree-highlight');
    setTimeout(() => el.classList.remove('branchtree-highlight'), 3500);
  }

  /** Scroll to a stored node if it is visible on the page right now. */
  function locateNodeOnPage(adapter, node) {
    let msgs;
    try {
      msgs = adapter.getMessages();
    } catch {
      msgs = [];
    }
    const target = msgs.find((m) => sameMessage(node, m));
    if (!target) return false;
    flashMessage(target.el);
    return true;
  }

  // ---------------------------------------------------------------------------
  // Waiting for the page to settle after an arrow click
  // ---------------------------------------------------------------------------

  async function waitForChangeAt(adapter, index, beforeText, token, deadline) {
    const until = Math.min(Date.now() + SETTLE_TIMEOUT_MS, deadline);
    while (Date.now() < until && token === navToken) {
      await sleep(140);
      if (BT.adapters.isGenerating(adapter)) continue;
      let msgs;
      try {
        msgs = adapter.getMessages();
      } catch {
        continue;
      }
      const now = msgs[index] ? normalize(msgs[index].text) : '';
      if (now && now !== beforeText) {
        // Changed — give one extra beat for the rest of the turn to render.
        await sleep(160);
        return true;
      }
    }
    return false;
  }

  /**
   * Click through the arrows on the turn at `index` until it shows `desired`.
   * Sweeps forward (next) to the end, then backward. Returns true on match.
   */
  async function stepSiblingsAt(adapter, index, desired, token, deadline, onStatus) {
    for (const direction of ['next', 'prev']) {
      let guard = 0;
      while (Date.now() < deadline && token === navToken && guard++ < 12) {
        let msgs;
        try {
          msgs = adapter.getMessages();
        } catch {
          return false;
        }
        const current = msgs[index];
        if (!current) return false;
        if (sameMessage(desired, current)) return true;

        const controls = await controlsFor(adapter, current.el);
        if (!controls) return false;
        const btn = direction === 'next' ? controls.next : controls.prev;
        if (isDisabled(btn)) break; // end of this direction — try the other
        if (Number.isFinite(controls.total)) {
          onStatus?.(
            `Flipping to version ${direction === 'next' ? controls.index + 1 : controls.index - 1} of ${controls.total}…`
          );
        }
        const before = normalize(current.text);
        btn.click();
        await waitForChangeAt(adapter, index, before, token, deadline);
      }
      // Re-check after the sweep ended (the last click may have matched).
      try {
        const msgs = adapter.getMessages();
        if (msgs[index] && sameMessage(desired, msgs[index])) return true;
      } catch {
        /* keep trying the other direction */
      }
    }
    return false;
  }

  // ---------------------------------------------------------------------------
  // The full walk
  // ---------------------------------------------------------------------------

  /**
   * Bring the branch containing `targetId` onto the page and scroll to it.
   * @returns {{ok: boolean, error?: string}}
   */
  async function switchToNode(state, targetId, adapter, { onStatus } = {}) {
    const path = BT.tree.pathToNode(state, targetId);
    if (path.length === 0) return { ok: false, error: 'unknown-node' };

    const token = ++navToken;
    navState.active = true;
    const deadline = Date.now() + TOTAL_DEADLINE_MS;

    try {
      let forkBudget = path.length + 4;
      while (Date.now() < deadline && token === navToken && forkBudget-- > 0) {
        // Never fight the site while it is writing a reply.
        while (BT.adapters.isGenerating(adapter) && Date.now() < deadline && token === navToken) {
          await sleep(250);
        }

        let msgs;
        try {
          msgs = adapter.getMessages();
        } catch {
          msgs = [];
        }
        const i = divergenceIndex(path, msgs);

        if (i >= path.length) {
          // Whole path is on screen — done.
          const el = msgs[path.length - 1]?.el;
          if (el) flashMessage(el);
          return { ok: true };
        }

        if (i >= msgs.length) {
          // Page shows a strict prefix of the path — likely still rendering
          // after the previous switch. Wait for more turns to appear.
          await sleep(400);
          continue;
        }

        onStatus?.('Switching the page to that branch…');
        const found = await stepSiblingsAt(adapter, i, path[i], token, deadline, onStatus);
        if (!found) {
          // Could not reach the sibling: arrows missing or version not there.
          const controls = await controlsFor(adapter, msgs[i].el);
          return {
            ok: false,
            error: controls
              ? 'Couldn’t find that version behind the site’s arrows.'
              : 'This site isn’t showing branch arrows for that step.',
          };
        }
      }
      return {
        ok: false,
        error: token === navToken ? 'That took too long — the page kept changing.' : 'cancelled',
      };
    } finally {
      if (token === navToken) navState.active = false;
    }
  }

  function cancelNavigation() {
    navToken++;
    navState.active = false;
  }

  BT.navigate = { switchToNode, locateNodeOnPage, isNavigating, cancelNavigation, sameMessage };
})();
