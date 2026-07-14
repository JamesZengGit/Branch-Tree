// BranchTree orchestrator. Runs on the chat page itself:
//  - reads the current conversation automatically on open (no setup),
//  - merges stable snapshots into the stored tree (chrome.storage.local),
//  - feeds the overlay and services its clicks (center + switch the page's
//    branch by driving the site's own arrows),
//  - warns—without ever blocking—when the user types into a cancelled branch,
//    and brings a branch back automatically when new content lands on it.

(() => {
  'use strict';
  if (window.__branchtreeLoaded) return;
  window.__branchtreeLoaded = true;

  const BT = globalThis.BranchTree;
  const { tree, heuristics, adapters, navigate, overlay, llm } = BT;
  const normalize = adapters.normalize;

  const adapter = adapters.pickAdapter();

  // -------------------------------------------------------------------------
  // Per-conversation state, persisted locally (and only locally)
  // -------------------------------------------------------------------------

  const convStorageKey = () =>
    `bt:conv:${adapter.platform}:${encodeURIComponent(location.pathname)}`;

  let state = freshState();
  let storageKey = convStorageKey();

  function freshState() {
    return {
      id: `${adapter.platform}:${location.pathname}`,
      platform: adapter.platform,
      title: '',
      url: location.href,
      nodes: {},
      activePath: [],
      stashed: {},
    };
  }

  async function loadState() {
    storageKey = convStorageKey();
    try {
      const obj = await chrome.storage.local.get(storageKey);
      state = obj[storageKey] || freshState();
      state.stashed = state.stashed || {};
    } catch {
      state = freshState();
    }
  }

  let persistTimer = null;
  function persist() {
    clearTimeout(persistTimer);
    persistTimer = setTimeout(() => {
      state.title = document.title.replace(/ [-—|] (ChatGPT|Claude|Grok).*$/i, '').trim();
      state.url = location.href;
      chrome.storage.local.set({ [storageKey]: state }).catch(() => {});
    }, 150);
  }

  // -------------------------------------------------------------------------
  // Snapshotting (dev0's two guards: placeholder filter + stability gate —
  // a snapshot only counts once the same content is seen twice ~700ms apart
  // and never while a reply is being generated)
  // -------------------------------------------------------------------------

  const TRANSIENT_RE =
    /^(?:thinking(?: longer[^\n.…]{0,40})?|thought for [^\n.…]{0,40}|reasoning|analyzing|searching(?: the web)?|browsing|researching|working|generating|drafting|reading)[.…\s]*$/i;

  const isTransientText = (text) => {
    const t = normalize(text);
    return t.length < 80 && TRANSIENT_RE.test(t);
  };

  // ChatGPT threads strictly alternate user → assistant. An open "edit
  // message" box replaces the user turn in the DOM, so a capture taken then
  // shows an invalid sequence and would attach the reply at the wrong depth.
  function threadInEditMode(messages) {
    if (adapter.platform !== 'chatgpt') return false;
    if (messages.some((m, i) => m.role !== (i % 2 === 0 ? 'user' : 'assistant'))) return true;
    for (const ta of document.querySelectorAll('main textarea')) {
      if (ta.closest('[data-message-author-role], article')) return true;
    }
    return false;
  }

  let lastSentHash = '';
  let candidateHash = null;
  let generatingDefers = 0;

  const snapshotHash = (messages) =>
    messages.map((m) => m.role + '\x01' + normalize(m.text)).join('\x02');

  function resetSnapshotGate() {
    lastSentHash = '';
    candidateHash = null;
    generatingDefers = 0;
  }

  function takeSnapshot() {
    // While a reply streams, wait — the final text arrives in one clean
    // snapshot when generation ends. Capped so a misdetected stop button
    // can't silence us forever. Also hold off while we ourselves are
    // clicking through branch arrows.
    if ((adapters.isGenerating(adapter) || navigate.isNavigating()) && generatingDefers < 30) {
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
    if (threadInEditMode(messages)) return; // observer fires again when the box closes

    const hash = location.pathname + '\x03' + snapshotHash(messages);
    if (hash === lastSentHash) return;
    if (hash !== candidateHash) {
      candidateHash = hash; // first sighting — send only if still there in 700ms
      setTimeout(takeSnapshot, 700);
      return;
    }
    lastSentHash = hash;
    acceptSnapshot(messages);
  }

  function acceptSnapshot(messages) {
    if (tree.violatesAlternation(adapter.platform, messages)) return;
    tree.pruneArtifacts(state, adapter.platform);
    const dirty = tree.integrateSnapshot(
      state,
      messages.map(({ role, text }) => ({ role, text }))
    );

    // New content must never be invisible: fresh nodes under a cancelled
    // branch lift the stash flag.
    const restored = tree.autoRestoreForNewNodes(state, dirty);
    if (restored.length > 0) {
      stashTypingWarnedFor = null;
      overlay.dismissToast('stash-typing');
      overlay.showToast('That branch is back on the map — you added something new to it.');
    }

    persist();
    overlay.render(state);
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
  setInterval(async () => {
    if (location.pathname !== lastPath) {
      lastPath = location.pathname;
      resetSnapshotGate();
      navigate.cancelNavigation();
      await loadState();
      overlay.render(state);
      scheduleSnapshot();
    }
  }, 1200);

  // -------------------------------------------------------------------------
  // Overlay callbacks
  // -------------------------------------------------------------------------

  async function onNodeClick(nodeId) {
    // 1. The tree centers on the node and focus mode kicks in around it.
    overlay.focusOn(nodeId);
    // 2. The page itself switches to that branch via the site's own arrows.
    const res = await navigate.switchToNode(state, nodeId, adapter, {
      onStatus: (text) => overlay.showToast(text, { key: 'nav', sticky: true }),
    });
    overlay.dismissToast('nav');
    if (!res.ok && res.error !== 'cancelled') {
      overlay.showToast(`Couldn't bring that branch up on the page — ${res.error}`, {
        warn: true,
      });
    }
    setTimeout(takeSnapshot, 400); // let the map catch up with the page
  }

  function onCancelBranch(nodeId) {
    tree.stashBranch(state, nodeId);
    if (overlay.view.focusNodeId && !state.nodes[overlay.view.focusNodeId]) {
      overlay.view.focusNodeId = null;
    }
    persist();
    overlay.render(state);
    overlay.showToast('Branch cancelled — it’s waiting in Stashed if you need it.');
  }

  function onRestoreBranch(nodeId) {
    tree.restoreBranch(state, nodeId);
    stashTypingWarnedFor = null;
    overlay.dismissToast('stash-typing');
    persist();
    overlay.render(state);
    overlay.showToast('Branch is back on the map.');
  }

  // Optional LLM summaries: merge so a test/dev endpoint override survives a
  // save from the settings dialog.
  async function onSaveLlmConfig(partial) {
    try {
      const cur = (await chrome.storage.local.get('bt:llm'))['bt:llm'] || {};
      await chrome.storage.local.set({ 'bt:llm': { ...cur, ...partial } });
    } catch {
      /* storage unavailable — nothing to save */
    }
  }

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || !changes['bt:llm']) return;
    llm.reset(changes['bt:llm'].newValue);
    overlay.render(state); // re-render so paragraphs upgrade (or fall back)
  });

  // Refresh button → reload the extension from disk (pick up an update) and
  // refresh this tab. The worker handles the reload; our context is about to
  // be torn down, so a rejection here is expected, not an error.
  function onReloadBuild() {
    overlay.showToast('Reloading BranchTree…', { key: 'reload', sticky: true });
    chrome.runtime.sendMessage({ type: 'BT_RELOAD_BUILD' }).catch(() => {
      overlay.showToast(
        'Couldn’t reload on its own — open chrome://extensions and click the reload arrow.',
        { warn: true }
      );
    });
  }

  // Delete/clear the stored tree for this conversation (map-only, like dev0).
  async function onClearMap() {
    try {
      await chrome.storage.local.remove(storageKey);
    } catch {
      /* storage unavailable */
    }
    state = freshState();
    resetSnapshotGate();
    stashTypingWarnedFor = null;
    overlay.render(state);
    overlay.showToast('Map cleared. It’ll fill in again from what’s on the page.');
    setTimeout(takeSnapshot, 400); // rebuild from the visible thread
  }

  // -------------------------------------------------------------------------
  // Typing into a cancelled branch → a friendly, non-blocking heads-up
  // -------------------------------------------------------------------------

  let stashTypingWarnedFor = null; // branch tail we already warned about

  function currentStashedAncestors() {
    const tail = (state.activePath || []).filter((id) => state.nodes[id]).pop();
    if (!tail || !tree.isStashed(state, tail)) return null;
    const roots = [];
    let cur = state.nodes[tail];
    while (cur) {
      if (state.stashed[cur.id]) roots.push(cur.id);
      cur = state.nodes[cur.parentId];
    }
    return { tail, roots };
  }

  function onComposerInput(e) {
    const composer = adapter.getComposer();
    if (!composer) return;
    const target = e.target;
    if (target !== composer && !(composer.contains && composer.contains(target))) return;
    const text = adapters.composerText(composer).trim();
    if (!text) {
      stashTypingWarnedFor = null; // cleared the box — re-arm the warning
      return;
    }
    const hit = currentStashedAncestors();
    if (!hit) return;
    if (stashTypingWarnedFor === hit.tail) return;
    stashTypingWarnedFor = hit.tail;
    overlay.showToast(
      'Heads-up: you’re writing in a branch you cancelled. If you send this, the branch comes back on the map by itself.',
      {
        key: 'stash-typing',
        sticky: true,
        warn: true,
        actionLabel: 'Bring it back now',
        onAction: () => {
          for (const id of hit.roots) tree.restoreBranch(state, id);
          stashTypingWarnedFor = null;
          persist();
          overlay.render(state);
          overlay.showToast('Branch is back on the map.');
        },
      }
    );
  }

  document.addEventListener('input', onComposerInput, true);

  // -------------------------------------------------------------------------
  // Boot: read the conversation right away — no buttons to configure first
  // -------------------------------------------------------------------------

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg?.type === 'BT_TOGGLE_OVERLAY') {
      overlay.setCollapsed(!overlay.view.collapsed);
      sendResponse({ ok: true });
    }
    return false;
  });

  (async () => {
    overlay.init({
      onNodeClick,
      onCancelBranch,
      onRestoreBranch,
      onUiState: saveUiState,
      onSaveLlmConfig,
      onReloadBuild,
      onClearMap,
    });
    await llm.init({ getState: () => state, persist });
    try {
      const { ['bt:ui']: uiState } = await chrome.storage.local.get('bt:ui');
      if (uiState?.collapsed) overlay.setCollapsed(true);
    } catch {
      /* first run */
    }
    await loadState();
    overlay.render(state); // previously-seen branches show immediately
    setTimeout(takeSnapshot, 400); // …and the live page right after
    setTimeout(takeSnapshot, 1600);
  })();

  function saveUiState(uiState) {
    chrome.storage.local.set({ 'bt:ui': uiState }).catch(() => {});
  }

  // Capture diagnostics. In DevTools, select the "BranchTree" context in the
  // console dropdown, then run: __branchtreeDebug()
  window.__branchtreeDebug = () => {
    let messages = [];
    let error = null;
    try {
      messages = adapter.getMessages();
    } catch (e) {
      error = e.message;
    }
    const info = {
      platform: adapter.platform,
      captured: messages.length,
      nodes: Object.keys(state.nodes).length,
      activePath: state.activePath,
      stashed: Object.keys(state.stashed || {}),
      generating: adapters.isGenerating(adapter),
      navigating: navigate.isNavigating(),
      error,
    };
    console.log(info);
    return info;
  };
})();
