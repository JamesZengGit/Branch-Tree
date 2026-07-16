// The BranchTree overlay: an almost-transparent panel pinned to the top-right
// of the chat page. It renders the conversation as a top-down tree (root at
// the top), supports focus mode with sibling-context folding, per-node
// prompt↔context toggles, end-of-branch context paragraphs, and the
// Cancelled/Stashed flow. All text is written with non-technical users in
// mind — no jargon in anything user-facing.
//
// Rendering pipeline: compute which nodes are visible (full cards vs folded
// stubs), render the cards, measure them, lay them out top-down (a node is
// centered over its children), then draw the connecting curves in SVG.

(() => {
  'use strict';
  const BT = (globalThis.BranchTree = globalThis.BranchTree || {});
  const T = () => BT.tree;
  const H = () => BT.heuristics;

  const NODE_W = 168;
  const H_GAP = 14;
  const V_GAP = 30;
  const MARGIN = 24;
  const FOCUS_LEAF_THRESHOLD = 4; // more visible endings than this on one level → focus mode

  // ---------------------------------------------------------------------------
  // View state (view-only — folding never touches the stored tree; the one
  // persisted flag, stashing, lives on the state object itself)
  // ---------------------------------------------------------------------------

  const view = {
    focusNodeId: null, // click-to-center focus target
    focusMode: false, // "show only where you are" (auto or manual)
    autoFocusArmed: true,
    pinned: new Set(), // leaf ids labeled to stay visible in focus mode
    nodeToggles: new Map(), // nodeId -> 'prompt' | 'context'
    expanded: new Set(), // nodeId -> card unfolded to show the whole message
    tx: 0,
    ty: 0,
    scale: 1,
    collapsed: false,
    stashOpen: false,
    centeredOnce: false,
  };

  let host = null;
  let root = null; // shadow root
  let ui = {}; // named elements
  let callbacks = {};
  let currentState = null;
  let positions = new Map(); // nodeId -> {x, y, w, h}

  const el = (tag, props = {}, children = []) => {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) {
      if (k === 'class') node.className = v;
      else if (k === 'text') node.textContent = v;
      else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
      else node.setAttribute(k, v);
    }
    for (const c of children) node.appendChild(c);
    return node;
  };

  const CSS = `
    :host { all: initial; }
    * { box-sizing: border-box; font-family: -apple-system, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; }
    .hidden { display: none !important; }
    .panel {
      position: fixed; top: 14px; right: 14px;
      width: min(400px, 92vw);
      max-height: 74vh;
      display: flex; flex-direction: column;
      background: rgba(22, 26, 24, 0.86);
      color: #eef2ef;
      border: 1px solid rgba(255,255,255,0.14);
      border-radius: 14px;
      box-shadow: 0 8px 28px rgba(0,0,0,0.35);
      backdrop-filter: blur(6px);
      opacity: 0.22;
      transition: opacity 0.25s ease;
      z-index: 2147483000;
      overflow: hidden;
    }
    .panel:hover, .panel:focus-within, .panel.awake { opacity: 1; }
    .panel.hidden { display: none; }

    .pill {
      position: fixed; top: 14px; right: 14px;
      width: 40px; height: 40px; border-radius: 50%;
      display: flex; align-items: center; justify-content: center;
      background: rgba(22, 26, 24, 0.85); color: #fff;
      border: 1px solid rgba(255,255,255,0.2);
      font-size: 20px; cursor: pointer;
      opacity: 0.35; transition: opacity 0.25s ease;
      z-index: 2147483000;
    }
    .pill:hover { opacity: 1; }
    .pill.hidden { display: none; }

    .header {
      display: flex; align-items: center; gap: 6px; flex-wrap: wrap;
      padding: 8px 10px; flex: 0 0 auto;
      border-bottom: 1px solid rgba(255,255,255,0.1);
    }
    .title { font-size: 12px; font-weight: 600; letter-spacing: 0.2px; flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .hbtn {
      border: 1px solid rgba(255,255,255,0.18); background: rgba(255,255,255,0.06);
      color: inherit; font-size: 11px; border-radius: 8px; padding: 3px 8px; cursor: pointer;
      white-space: nowrap;
    }
    .hbtn:hover { background: rgba(255,255,255,0.16); }
    .hbtn.on { background: #2f6f5a; border-color: #3f8f75; }

    .viewport { position: relative; flex: 1 1 auto; height: min(48vh, 520px); min-height: 140px; overflow: hidden; cursor: grab; touch-action: none; }
    .viewport.dragging { cursor: grabbing; }
    .canvas { position: absolute; left: 0; top: 0; transform-origin: 0 0; transition: transform 0.35s ease; }
    .canvas.no-anim { transition: none; }
    .edges { position: absolute; left: 0; top: 0; overflow: visible; pointer-events: none; }
    .edges path { fill: none; stroke: rgba(255,255,255,0.28); stroke-width: 1.5; }
    .edges path.active { stroke: #4cc39a; stroke-width: 2.2; }

    .zoombar { position: absolute; right: 8px; bottom: 8px; display: flex; gap: 4px; z-index: 5; }
    .zoombar button {
      width: 24px; height: 24px; border-radius: 6px; border: 1px solid rgba(255,255,255,0.2);
      background: rgba(22,26,24,0.9); color: #fff; cursor: pointer; font-size: 13px; line-height: 1;
    }

    .empty { padding: 26px 18px; font-size: 12px; color: #b9c4bd; text-align: center; }

    .card {
      position: absolute; width: ${NODE_W}px;
      background: rgba(38, 44, 41, 0.96);
      border: 1.5px solid rgba(255,255,255,0.16);
      border-radius: 10px; padding: 6px 8px 7px;
      font-size: 11px; line-height: 1.35; cursor: pointer;
      user-select: none;
    }
    .card:hover { border-color: rgba(255,255,255,0.45); }
    .card.user { border-left: 4px solid #5b8def; }
    .card.assistant { border-left: 4px solid #4cc39a; }
    .card.onpath { box-shadow: 0 0 0 1.5px rgba(76,195,154,0.55); }
    .card.stub { border-style: dashed; opacity: 0.92; background: rgba(32, 36, 34, 0.94); }
    .card.focused { box-shadow: 0 0 0 2.5px #7fd8b8; }
    .card.expanded { width: 260px; }

    .crow { display: flex; align-items: center; gap: 5px; margin-bottom: 3px; }
    .cbtn {
      border: none; background: rgba(255,255,255,0.1); color: #dfe7e2; cursor: pointer;
      border-radius: 5px; font-size: 10px; width: 18px; height: 18px; line-height: 1; padding: 0;
      flex: 0 0 auto;
    }
    .cbtn:hover { background: rgba(255,255,255,0.28); }
    .cbtn.pinned { background: #6b5d1f; }
    .role { font-size: 9.5px; text-transform: uppercase; letter-spacing: 0.4px; color: #9fb3a8; margin-right: auto; }
    .here { font-size: 9px; background: #2f6f5a; color: #dff7ec; border-radius: 6px; padding: 1px 5px; white-space: nowrap; }
    .star-badge { font-size: 10px; color: #ffd66b; }
    .cbtn.menu { font-size: 13px; font-weight: 700; }

    .node-menu {
      position: fixed; z-index: 2147483600; width: 184px;
      background: #232825; border: 1px solid rgba(255,255,255,0.22);
      border-radius: 10px; padding: 4px; box-shadow: 0 8px 24px rgba(0,0,0,0.5);
      display: flex; flex-direction: column; gap: 2px;
    }
    .node-menu.hidden { display: none; }
    .menu-item {
      text-align: left; background: transparent; border: none; color: #eef2ef;
      font-size: 11.5px; padding: 7px 8px; border-radius: 7px; cursor: pointer; white-space: nowrap;
    }
    .menu-item:hover { background: rgba(255,255,255,0.12); }
    .hiddenbadge { font-size: 9px; background: rgba(255,255,255,0.12); border-radius: 6px; padding: 1px 5px; white-space: nowrap; }

    .body { color: #eef2ef; overflow: hidden; display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 4; word-break: break-word; white-space: pre-wrap; }
    .body.ctx { color: #cfe3d8; font-style: italic; -webkit-line-clamp: 8; }
    .body.full, .leafctx.full {
      display: block; -webkit-line-clamp: unset;
      max-height: 280px; overflow-y: auto; overscroll-behavior: contain;
      cursor: auto; user-select: text;
    }
    .leafctx {
      margin-top: 6px; padding-top: 5px; border-top: 1px dashed rgba(255,255,255,0.18);
      color: #b9d2c6; font-style: italic; font-size: 10.5px; white-space: pre-wrap;
      overflow: hidden; display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 5; word-break: break-word;
    }
    .leafctx b { font-style: normal; font-weight: 600; color: #9fc7b4; font-size: 9px; text-transform: uppercase; letter-spacing: 0.4px; display: block; }
    .body.ctx.ai-made::before, .leafctx.ai-made b::after { content: ' ✨'; color: #ffd66b; }

    .stash { flex: 0 0 auto; border-top: 1px solid rgba(255,255,255,0.12); max-height: 30%; overflow-y: auto; }
    .stash-head { padding: 7px 10px 2px; font-size: 11px; font-weight: 600; color: #d8c9a3; }
    .stash-sub { padding: 0 10px 6px; font-size: 10px; color: #a8b3ac; }
    .stash-item { display: flex; gap: 8px; align-items: flex-start; padding: 6px 10px; border-top: 1px dashed rgba(255,255,255,0.08); }
    .stash-info { flex: 1 1 auto; min-width: 0; }
    .stash-label { font-size: 11px; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .stash-note { font-size: 10px; color: #a8b3ac; overflow: hidden; display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; }
    .stash-tag { font-size: 9px; color: #d8a3a3; text-transform: uppercase; letter-spacing: 0.4px; }

    .toasts { position: absolute; left: 8px; right: 8px; bottom: 8px; display: flex; flex-direction: column; gap: 6px; z-index: 20; pointer-events: none; }
    .toast {
      background: rgba(18, 20, 19, 0.97); border: 1px solid rgba(255,255,255,0.2);
      border-radius: 10px; padding: 8px 10px; font-size: 11px; color: #f2f5f3;
      display: flex; align-items: center; gap: 8px; pointer-events: auto;
      box-shadow: 0 4px 14px rgba(0,0,0,0.4);
    }
    .toast.warn { border-color: #c9a23f; }
    .toast button { flex: 0 0 auto; }

    .dialog-scrim {
      position: absolute; inset: 0; background: rgba(10, 12, 11, 0.72);
      display: flex; align-items: center; justify-content: center; z-index: 30;
    }
    .dialog {
      background: #232825; border: 1px solid rgba(255,255,255,0.22); border-radius: 12px;
      padding: 14px; width: 86%; font-size: 12px; box-shadow: 0 10px 30px rgba(0,0,0,0.5);
    }
    .dialog h3 { margin: 0 0 6px; font-size: 13px; }
    .dialog p { margin: 0 0 12px; color: #c9d4cd; line-height: 1.45; }
    .dialog .row { display: flex; gap: 8px; justify-content: flex-end; }
    .danger { background: #7a2e2e !important; border-color: #a04040 !important; }
    .dialog label.opt { display: flex; gap: 8px; align-items: flex-start; margin: 10px 0 6px; cursor: pointer; }
    .dialog label.opt b { font-size: 12px; }
    .dialog .fine { font-size: 10.5px; color: #a8b3ac; margin: 4px 0 10px; line-height: 1.4; }
    .dialog input.key {
      width: 100%; padding: 6px 8px; margin: 2px 0 10px;
      background: rgba(255,255,255,0.07); border: 1px solid rgba(255,255,255,0.22);
      border-radius: 8px; color: #eef2ef; font-size: 11px;
    }
    .maps { max-height: 46vh; overflow-y: auto; margin: 6px 0 12px; }
    .map-row { display: flex; align-items: center; gap: 8px; padding: 7px 2px; border-top: 1px solid rgba(255,255,255,0.1); }
    .map-info { flex: 1 1 auto; min-width: 0; }
    .map-title { font-size: 12px; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .map-actions { flex: 0 0 auto; display: flex; align-items: center; gap: 4px; }
    .dialog .subhead { font-size: 11px; font-weight: 600; margin: 12px 0 4px; color: #cfe3d8; }
    .overview { white-space: pre-wrap; max-height: 50vh; overflow-y: auto; margin: 6px 0 12px; font-size: 12px; line-height: 1.5; }
    .overview.ai-made::before { content: '✨ '; color: #ffd66b; }
  `;

  // ---------------------------------------------------------------------------
  // Visibility: which nodes show as full cards, which fold into stubs
  // ---------------------------------------------------------------------------

  function stashHiddenSet(state) {
    const hidden = new Set();
    for (const id of T().stashedRootIds(state)) {
      hidden.add(id);
      for (const d of T().descendantIds(state, id)) hidden.add(d);
    }
    return hidden;
  }

  const visibleChildren = (state, id, stashHidden) =>
    T().childrenOf(state, id).filter((c) => !stashHidden.has(c.id));

  /** Leaves of the stash-filtered tree, with their depth (root children = 0). */
  function visibleLeaves(state, stashHidden) {
    const out = [];
    const walk = (id, depth) => {
      const kids = visibleChildren(state, id, stashHidden);
      if (id !== 'root' && kids.length === 0) out.push({ id, depth });
      for (const k of kids) walk(k.id, depth + 1);
    };
    walk('root', -1);
    return out;
  }

  /**
   * @returns {{full: Set<string>, stubs: Set<string>}} — `full` nodes render
   * expanded; `stubs` render as folded cards (context body, subtree hidden).
   * Anything in neither set is not rendered at all.
   */
  function computeVisible(state) {
    const stashHidden = stashHiddenSet(state);
    const full = new Set();
    const stubs = new Set();

    const keepChainAndSubtree = (id) => {
      for (const n of T().pathToNode(state, id)) full.add(n.id);
      for (const d of T().descendantIds(state, id)) if (!stashHidden.has(d)) full.add(d);
    };

    const focusId =
      view.focusNodeId && state.nodes[view.focusNodeId] && !stashHidden.has(view.focusNodeId)
        ? view.focusNodeId
        : null;

    if (focusId) {
      keepChainAndSubtree(focusId);
    } else if (view.focusMode) {
      const tail = (state.activePath || []).filter((id) => state.nodes[id]).pop() || null;
      const leaves = visibleLeaves(state, stashHidden);
      // Keep the current path plus the path to any starred node (a star now
      // works on any node, not only leaves).
      const keepIds = [];
      if (tail) keepIds.push(tail);
      for (const id of view.pinned) {
        if (state.nodes[id] && !stashHidden.has(id)) keepIds.push(id);
      }
      if (keepIds.length === 0 && leaves.length > 0) keepIds.push(leaves[0].id);
      for (const id of keepIds) {
        for (const n of T().pathToNode(state, id)) full.add(n.id);
      }
    } else {
      const walk = (id) => {
        for (const c of visibleChildren(state, id, stashHidden)) {
          full.add(c.id);
          walk(c.id);
        }
      };
      walk('root');
      return { full, stubs };
    }

    // Siblings at each fork along visible paths stay at their level as folded
    // stubs; only their descendants hide.
    for (const id of [...full]) {
      const parentId = state.nodes[id]?.parentId;
      if (parentId === undefined) continue;
      for (const sib of visibleChildren(state, parentId, stashHidden)) {
        if (!full.has(sib.id)) stubs.add(sib.id);
      }
    }
    return { full, stubs };
  }

  /** Too many endings on one level? (stashed branches never count) */
  function tooManyLeaves(state) {
    const byDepth = {};
    for (const { depth } of visibleLeaves(state, stashHiddenSet(state))) {
      byDepth[depth] = (byDepth[depth] || 0) + 1;
      if (byDepth[depth] > FOCUS_LEAF_THRESHOLD) return true;
    }
    return false;
  }

  // ---------------------------------------------------------------------------
  // Card rendering
  // ---------------------------------------------------------------------------

  const roleLabel = (state, node) =>
    node.role === 'user' ? 'You' : H().PLATFORM_NAMES[state.platform] || 'Reply';

  /**
   * Optionally upgrade a heuristic paragraph with an LLM-written one (only
   * when the user opted in with their own key). The heuristic text is already
   * on screen; this swaps it if/when a better one arrives. `apply` receives
   * the text and must tolerate the card having been re-rendered meanwhile.
   */
  function upgradeParagraph(state, kind, nodeId, holder, apply) {
    if (!BT.llm?.enabled()) return;
    const done = (text) => {
      apply(text);
      holder.dataset.ai = '1';
      holder.classList.add('ai-made'); // shows a ✨ so it's clearly AI-written
      holder.title = 'Summarized with your AI key';
    };
    const cached = BT.llm.paragraph(kind, state, nodeId, (text) => {
      if (holder.isConnected) done(text);
    });
    if (cached) done(cached);
  }

  function buildCard(state, node, mode, activeSet, tailId, isVisualLeaf) {
    const isStub = mode === 'stub';
    const card = el('div', {
      class:
        `card ${node.role}` +
        (activeSet.has(node.id) ? ' onpath' : '') +
        (isStub ? ' stub' : '') +
        (!isStub && view.expanded.has(node.id) ? ' expanded' : '') +
        (view.focusNodeId === node.id ? ' focused' : ''),
      'data-node-id': node.id,
      'data-mode': isStub ? 'stub' : 'full',
      role: 'button',
      tabindex: '0',
      onclick: (e) => {
        if (e.target.closest('.cbtn')) return;
        // Reading/selecting inside an unfolded message is not a navigation.
        if (e.target.closest('.body.full, .leafctx.full')) return;
        callbacks.onNodeClick?.(node.id);
      },
    });

    const row = el('div', { class: 'crow' });

    // Fold/unfold is the frequent action, so it gets its own top-left button
    // rather than living behind the ⋯ menu.
    if (!isStub) {
      const isOpen = view.expanded.has(node.id);
      row.appendChild(
        el('button', {
          class: 'cbtn expand',
          text: isOpen ? '▴' : '▾',
          title: isOpen ? 'Fold this box up' : 'Unfold the whole message',
          'aria-label': isOpen ? 'Fold this box' : 'Unfold this box',
          onclick: () => {
            isOpen ? view.expanded.delete(node.id) : view.expanded.add(node.id);
            renderTree();
          },
        })
      );
    }

    row.appendChild(el('span', { class: 'role', text: roleLabel(state, node) }));

    if (node.id === tailId) row.appendChild(el('span', { class: 'here', text: '● here' }));
    if (view.pinned.has(node.id)) row.appendChild(el('span', { class: 'star-badge', text: '★' }));

    if (isStub) {
      const hiddenCount = T().descendantIds(state, node.id).length;
      if (hiddenCount > 0)
        row.appendChild(el('span', { class: 'hiddenbadge', text: `+${hiddenCount} tucked away` }));
    }

    // The ⋯ menu holds the less-frequent actions: the summary/AI toggle,
    // star and disable. (Fold has its own button — see above.)
    row.appendChild(
      el('button', {
        class: 'cbtn menu',
        text: '⋯',
        title: 'More — summary, star, disable',
        'aria-label': 'Node actions',
        onclick: (e) => {
          e.stopPropagation();
          openNodeMenu(node.id, e.currentTarget, isStub);
        },
      })
    );
    card.appendChild(row);

    // Body: a stub always describes its hidden subtree; a full card obeys the
    // per-node toggle between the raw text and the context paragraph. The
    // unfolded state drops all truncation — the whole message, verbatim.
    const isOpen = !isStub && view.expanded.has(node.id);
    const full = isOpen ? ' full' : '';
    if (isStub) {
      const body = el('div', { class: 'body ctx', text: H().foldedContext(state, node.id) });
      card.appendChild(body);
      upgradeParagraph(state, 'stub', node.id, body, (t) => (body.textContent = t));
    } else if ((view.nodeToggles.get(node.id) || 'prompt') === 'context') {
      const body = el('div', { class: 'body ctx' + full, text: H().nodeContext(state, node.id) });
      card.appendChild(body);
      upgradeParagraph(state, 'node', node.id, body, (t) => (body.textContent = t));
    } else {
      card.appendChild(
        el('div', { class: 'body' + full, text: isOpen ? node.text : H().trunc(node.text, 220) })
      );
    }

    // End of a branch → the pick-it-back-up paragraph.
    if (!isStub && isVisualLeaf) {
      const ctx = el('div', { class: 'leafctx' + full });
      ctx.appendChild(el('b', { text: 'Where this thread stands' }));
      const textNode = document.createTextNode(H().branchContext(state, node.id));
      ctx.appendChild(textNode);
      card.appendChild(ctx);
      upgradeParagraph(state, 'branch', node.id, ctx, (t) => (textNode.textContent = t));
    }
    return card;
  }

  // ---------------------------------------------------------------------------
  // Layout: measure, then tidy top-down positions, then edges
  // ---------------------------------------------------------------------------

  function renderTree() {
    if (!currentState || view.collapsed) return;
    const state = currentState;
    const canvas = ui.canvas;
    canvas.querySelectorAll('.card').forEach((c) => c.remove());
    positions = new Map();

    const nodeCount = Object.keys(state.nodes).length;
    const { full, stubs } = computeVisible(state);
    const shown = new Set([...full, ...stubs]);
    ui.empty.classList.toggle('hidden', nodeCount > 0);
    if (nodeCount === 0) {
      ui.edges.replaceChildren();
      updateHeader(state); // keep the 🤖/Stashed buttons in sync even when empty
      return;
    }

    const activeSet = new Set(state.activePath || []);
    const tailId = (state.activePath || [])[Math.max(0, (state.activePath || []).length - 1)];
    const stashHidden = stashHiddenSet(state);

    // Build the shown tree structure (children in shown order).
    const shownChildren = (id) =>
      T()
        .childrenOf(state, id)
        .filter((c) => shown.has(c.id));

    // 1. Create + measure cards.
    const cards = new Map();
    for (const id of shown) {
      const node = state.nodes[id];
      const isStub = stubs.has(id);
      const isVisualLeaf =
        !isStub && visibleChildren(state, id, stashHidden).filter((c) => shown.has(c.id)).length === 0;
      const card = buildCard(state, node, isStub ? 'stub' : 'full', activeSet, tailId, isVisualLeaf);
      card.style.left = '0px';
      card.style.top = '0px';
      card.style.visibility = 'hidden';
      canvas.appendChild(card);
      cards.set(id, card);
    }
    const heights = new Map();
    const widths = new Map();
    for (const [id, card] of cards) {
      heights.set(id, card.offsetHeight);
      widths.set(id, card.offsetWidth || NODE_W); // expanded cards are wider
    }

    // 2. Depth rows: row height = tallest card on that level.
    const depthOf = new Map();
    const assignDepth = (id, d) => {
      if (id !== 'root') depthOf.set(id, d);
      for (const c of shownChildren(id)) assignDepth(c.id, d + 1);
    };
    assignDepth('root', -1);
    const rowH = [];
    for (const [id, d] of depthOf) rowH[d] = Math.max(rowH[d] || 0, heights.get(id) || 0);
    const rowY = [];
    let y = MARGIN;
    for (let d = 0; d < rowH.length; d++) {
      rowY[d] = y;
      y += (rowH[d] || 0) + V_GAP;
    }

    // 3. Tidy x positions: a subtree's width is the max of its own card and
    // the sum of its children's subtree widths; parents center over children.
    const subW = new Map();
    const cardW = (id) => widths.get(id) || NODE_W;
    const measure = (id) => {
      const kids = shownChildren(id);
      if (kids.length === 0) {
        subW.set(id, cardW(id));
        return subW.get(id);
      }
      let w = 0;
      for (const k of kids) w += measure(k.id);
      w += H_GAP * (kids.length - 1);
      w = Math.max(w, cardW(id));
      subW.set(id, w);
      return w;
    };
    const place = (id, left) => {
      const kids = shownChildren(id);
      const w = subW.get(id);
      if (id !== 'root') {
        positions.set(id, {
          x: left + w / 2 - cardW(id) / 2,
          y: rowY[depthOf.get(id)],
          w: cardW(id),
          h: heights.get(id) || 0,
        });
      }
      let cursor = left;
      // Children hug their own combined width, centered under the parent.
      const kidsW = kids.reduce((s, k) => s + subW.get(k.id), 0) + H_GAP * Math.max(0, kids.length - 1);
      cursor = left + (w - kidsW) / 2;
      for (const k of kids) {
        place(k.id, cursor);
        cursor += subW.get(k.id) + H_GAP;
      }
    };
    const roots = shownChildren('root');
    let x = MARGIN;
    for (const r of roots) {
      measure(r.id);
      place(r.id, x);
      x += subW.get(r.id) + H_GAP * 2;
    }

    // 4. Apply positions.
    let maxX = 0;
    let maxY = 0;
    for (const [id, card] of cards) {
      const p = positions.get(id);
      if (!p) continue;
      card.style.left = p.x + 'px';
      card.style.top = p.y + 'px';
      card.style.visibility = '';
      maxX = Math.max(maxX, p.x + p.w);
      maxY = Math.max(maxY, p.y + p.h);
    }
    canvas.style.width = maxX + MARGIN + 'px';
    canvas.style.height = maxY + MARGIN + 'px';

    // 5. Edges (parent bottom-center → child top-center).
    const svg = ui.edges;
    svg.setAttribute('width', maxX + MARGIN);
    svg.setAttribute('height', maxY + MARGIN);
    svg.replaceChildren();
    for (const id of shown) {
      const node = state.nodes[id];
      if (!node || node.parentId === 'root' || !positions.has(node.parentId)) continue;
      const p = positions.get(node.parentId);
      const c = positions.get(id);
      if (!p || !c) continue;
      const x1 = p.x + p.w / 2;
      const y1 = p.y + p.h;
      const x2 = c.x + c.w / 2;
      const y2 = c.y;
      const midY = (y1 + y2) / 2;
      const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      path.setAttribute('d', `M ${x1} ${y1} C ${x1} ${midY}, ${x2} ${midY}, ${x2} ${y2}`);
      if (activeSet.has(id) && activeSet.has(node.parentId)) path.setAttribute('class', 'active');
      svg.appendChild(path);
    }

    renderStash(state);
    updateHeader(state);

    if (!view.centeredOnce && tailId && positions.has(tailId)) {
      view.centeredOnce = true;
      centerOn(tailId, { animate: false });
    }
  }

  function updateHeader(state) {
    const folding = view.focusMode || !!view.focusNodeId;
    ui.focusToggle.classList.toggle('on', folding);
    ui.focusToggle.textContent = folding ? '🌳 Unfold all' : '🎯 Focus';
    ui.focusToggle.title = folding
      ? 'Unfold everything (currently focused on where you are)'
      : 'Show only where you are (and anything you starred)';
    const n = T().stashedRootIds(state).length;
    ui.stashBtn.textContent = `Stashed (${n})`;
    ui.stashBtn.classList.toggle('hidden', n === 0);
    if (n === 0) view.stashOpen = false;
    ui.stash.classList.toggle('hidden', !view.stashOpen || n === 0);

    const aiOn = !!BT.llm?.enabled();
    ui.aiBtn.classList.toggle('on', aiOn);
    ui.aiBtn.textContent = aiOn ? '🤖 AI on' : '🤖 AI off';
  }

  // ---------------------------------------------------------------------------
  // Stashed section
  // ---------------------------------------------------------------------------

  function renderStash(state) {
    const box = ui.stash;
    box.replaceChildren();
    const ids = T().stashedRootIds(state);
    if (ids.length === 0) return;
    box.appendChild(el('div', { class: 'stash-head', text: 'Stashed' }));
    box.appendChild(
      el('div', { class: 'stash-sub', text: 'Branches you cancelled. Bring one back anytime.' })
    );
    for (const id of ids) {
      if (!state.nodes[id]) continue;
      const note = el('div', { class: 'stash-note', text: H().foldedContext(state, id) });
      upgradeParagraph(state, 'stub', id, note, (t) => (note.textContent = t));
      const info = el('div', { class: 'stash-info' }, [
        el('div', { class: 'stash-label', text: H().branchLabel(state, id) }),
        note,
        el('div', {
          class: 'stash-tag',
          text: `Cancelled ${H().timeAgo(state.stashed[id]?.at) || ''}`,
        }),
      ]);
      const restore = el('button', {
        class: 'hbtn',
        text: 'Bring back',
        onclick: () => callbacks.onRestoreBranch?.(id),
      });
      box.appendChild(el('div', { class: 'stash-item' }, [info, restore]));
    }
  }

  // ---------------------------------------------------------------------------
  // Per-node ⋯ menu: fold, star, disable
  // ---------------------------------------------------------------------------

  function closeNodeMenu() {
    ui.nodeMenu?.classList.add('hidden');
  }

  function openNodeMenu(nodeId, anchor, isStub) {
    const state = currentState;
    if (!state?.nodes[nodeId]) return;
    const menu = ui.nodeMenu;
    menu.replaceChildren();

    const item = (text, onClick) =>
      el('button', {
        class: 'menu-item',
        text,
        onclick: () => {
          closeNodeMenu();
          onClick();
        },
      });

    // The summary/AI toggle: swaps this box between the original text and its
    // summary (which is AI-written, ✨, when 🤖 AI is on — otherwise on-device).
    if (!isStub) {
      const showing = view.nodeToggles.get(nodeId) || 'prompt';
      const aiOn = !!BT.llm?.enabled();
      menu.appendChild(
        item(
          showing === 'prompt'
            ? `❝  Show ${aiOn ? 'AI ' : ''}summary${aiOn ? ' ✨' : ''}`
            : '❝  Show the original text',
          () => {
            view.nodeToggles.set(nodeId, showing === 'prompt' ? 'context' : 'prompt');
            renderTree();
          }
        )
      );
    }
    const pinned = view.pinned.has(nodeId);
    menu.appendChild(
      item(pinned ? '★  Unstar (stop keeping in view)' : '☆  Star (keep in view during Focus)', () => {
        pinned ? view.pinned.delete(nodeId) : view.pinned.add(nodeId);
        renderTree();
      })
    );
    menu.appendChild(item('✕  Disable (move to Stashed)', () => confirmCancel(nodeId)));

    const r = anchor.getBoundingClientRect();
    menu.style.left = Math.max(6, Math.min(r.left - 150, window.innerWidth - 190)) + 'px';
    menu.style.top = r.bottom + 4 + 'px';
    menu.classList.remove('hidden');

    // Close on the next click anywhere outside the menu.
    setTimeout(() => {
      const onDoc = (ev) => {
        if (!menu.contains(ev.composedPath ? ev.composedPath()[0] : ev.target)) {
          closeNodeMenu();
          root.removeEventListener('click', onDoc, true);
          window.removeEventListener('click', onDoc, true);
        }
      };
      root.addEventListener('click', onDoc, true);
      window.addEventListener('click', onDoc, true);
    }, 0);
  }

  // ---------------------------------------------------------------------------
  // Confirm dialog for cancelling — always asks first
  // ---------------------------------------------------------------------------

  function confirmCancel(nodeId) {
    const state = currentState;
    if (!state?.nodes[nodeId]) return;
    closeDialog();
    const label = H().branchLabel(state, nodeId);
    const scrim = el('div', { class: 'dialog-scrim' });
    const keep = el('button', { class: 'hbtn', text: 'Keep it', onclick: () => closeDialog() });
    const doCancel = el('button', {
      class: 'hbtn danger',
      text: 'Cancel branch',
      onclick: () => {
        closeDialog();
        callbacks.onCancelBranch?.(nodeId);
      },
    });
    scrim.appendChild(
      el('div', { class: 'dialog' }, [
        el('h3', { text: 'Cancel this branch?' }),
        el('p', {
          text:
            `“${label}” and everything under it will be tucked away in the Stashed section — ` +
            'you can find it there and bring it back anytime. Nothing changes in the chat on the website.',
        }),
        el('div', { class: 'row' }, [keep, doCancel]),
      ])
    );
    scrim.addEventListener('click', (e) => e.target === scrim && closeDialog());
    ui.panel.appendChild(scrim);
    ui.panel.classList.add('awake');
    doCancel.focus();
  }

  function closeDialog() {
    ui.panel.querySelector('.dialog-scrim')?.remove();
    if (!ui.toasts.childElementCount) ui.panel.classList.remove('awake');
  }

  // ---------------------------------------------------------------------------
  // Saved maps: list every stored conversation map and delete any of them —
  // like dev0's conversation list + 🗑. Map-only: deleting never touches the
  // chat on the website, only BranchTree's saved copy.
  // ---------------------------------------------------------------------------

  async function openSavedMaps() {
    closeDialog();
    const scrim = el('div', { class: 'dialog-scrim' });
    const listBox = el('div', { class: 'maps', text: 'Loading…' });
    const dialog = el('div', { class: 'dialog' }, [
      el('h3', { text: 'Saved maps' }),
      el('p', {
        text:
          'Every conversation BranchTree has mapped is saved here on your computer. ' +
          'Delete any you don’t need — it only clears the map, never the chat on the website.',
      }),
      listBox,
      el('div', { class: 'row' }, [
        el('button', { class: 'hbtn', text: 'Close', onclick: () => closeDialog() }),
      ]),
    ]);
    scrim.appendChild(dialog);
    scrim.addEventListener('click', (e) => e.target === scrim && closeDialog());
    ui.panel.appendChild(scrim);
    ui.panel.classList.add('awake');
    await refreshMapsList(listBox);
  }

  async function refreshMapsList(listBox) {
    const maps = (await callbacks.getSavedMaps?.()) || [];
    listBox.replaceChildren();
    if (maps.length === 0) {
      listBox.appendChild(el('div', { class: 'fine', text: 'No saved maps yet.' }));
      return;
    }
    for (const mp of maps) {
      const row = el('div', { class: 'map-row', 'data-testid': 'bt-map-row' });
      const info = el('div', { class: 'map-info' }, [
        el('div', {
          class: 'map-title',
          text: (mp.current ? '● ' : '') + (mp.title || 'Untitled chat'),
        }),
        el('div', {
          class: 'fine',
          text:
            `${H().PLATFORM_NAMES[mp.platform] || mp.platform} · ${mp.nodes} step${mp.nodes === 1 ? '' : 's'}` +
            (mp.current ? ' · this chat' : '') +
            (mp.updatedAt ? ` · ${H().timeAgo(mp.updatedAt)}` : ''),
        }),
      ]);
      const actions = el('div', { class: 'map-actions' });
      const del = el('button', {
        class: 'hbtn danger',
        text: 'Delete',
        onclick: () => {
          actions.replaceChildren(
            el('span', { class: 'fine', text: 'Sure? ' }),
            el('button', {
              class: 'hbtn danger',
              text: 'Yes',
              onclick: async () => {
                await callbacks.onDeleteMap?.(mp.key);
                await refreshMapsList(listBox);
              },
            }),
            el('button', {
              class: 'hbtn',
              text: 'No',
              onclick: () => {
                actions.replaceChildren(del);
              },
            })
          );
        },
      });
      actions.appendChild(del);
      row.append(info, actions);
      listBox.appendChild(row);
    }
  }

  // ---------------------------------------------------------------------------
  // Overview: the topics discussed, what the user brought up, and what the
  // model added on the current branch. Heuristic immediately; upgraded by the
  // AI 'overview' summary when 🤖 is on.
  // ---------------------------------------------------------------------------

  function openOverview() {
    closeDialog();
    const state = currentState;
    const leaf = (state?.activePath || []).filter((id) => state.nodes[id]).pop();
    if (!leaf) {
      showToast('Chat a little first — there’s nothing to summarize yet.');
      return;
    }
    const scrim = el('div', { class: 'dialog-scrim' });
    const body = el('div', { class: 'overview', 'data-testid': 'bt-overview' });
    const textNode = document.createTextNode(H().overviewText(state, leaf));
    body.appendChild(textNode);
    // Upgrade with the AI 'overview' when enabled.
    if (BT.llm?.enabled()) {
      const apply = (t) => {
        textNode.textContent = t;
        body.classList.add('ai-made');
      };
      const cached = BT.llm.paragraph('overview', state, leaf, (t) => {
        if (body.isConnected) apply(t);
      });
      if (cached) apply(cached);
      else body.appendChild(el('div', { class: 'fine', text: '✨ asking OpenAI for a sharper overview…' }));
    }
    scrim.appendChild(
      el('div', { class: 'dialog' }, [
        el('h3', { text: 'This branch — overview' }),
        body,
        el('div', { class: 'row' }, [
          el('button', { class: 'hbtn', text: 'Close', onclick: () => closeDialog() }),
        ]),
      ])
    );
    scrim.addEventListener('click', (e) => e.target === scrim && closeDialog());
    ui.panel.appendChild(scrim);
    ui.panel.classList.add('awake');
  }

  // ---------------------------------------------------------------------------
  // The 🤖 AI on/off toggle (manual open/close). Needs a key: without one, it
  // sends the user to Settings to paste it; with one, it flips on/off and the
  // orchestrator reports back whether it actually worked.
  // ---------------------------------------------------------------------------

  function onAiToggleClick() {
    const cfg = BT.llm?.getConfig();
    if (!cfg?.apiKey) {
      showToast('First paste your OpenAI key in Settings and Save, then press 🤖 AI.', { warn: true });
      openSettings();
      return;
    }
    callbacks.onToggleAi?.();
  }

  // ---------------------------------------------------------------------------
  // Settings: the optional bring-your-own-key summaries (off by default)
  // ---------------------------------------------------------------------------

  function openSettings() {
    closeDialog();
    const cfg = BT.llm?.getConfig() || {};
    const enable = el('input', { type: 'checkbox', 'data-testid': 'bt-llm-enable' });
    enable.checked = !!cfg.enabled;
    const key = el('input', {
      class: 'key',
      type: 'password',
      placeholder: 'Paste your OpenAI key (sk-…)',
      'data-testid': 'bt-llm-key',
      autocomplete: 'off',
    });
    key.value = cfg.apiKey || '';

    const scrim = el('div', { class: 'dialog-scrim' });
    scrim.appendChild(
      el('div', { class: 'dialog' }, [
        el('h3', { text: 'Map settings' }),
        el('label', { class: 'opt' }, [
          enable,
          el('span', {}, [
            el('b', { text: 'Nicer summaries (optional)' }),
            el('div', {
              class: 'fine',
              text:
                'Normally the little summaries are made right on your device and nothing ' +
                'leaves your browser. Turn this on to have OpenAI write them instead, using ' +
                'your own key — parts of this conversation are then sent to OpenAI.',
            }),
          ]),
        ]),
        key,
        el('div', {
          class: 'fine',
          text: 'Your key is saved only in your browser and is only used when this is on.',
        }),
        el('div', { class: 'subhead', text: 'After an update' }),
        el('div', {
          class: 'fine',
          text: 'Got a new version of BranchTree? This loads it (the page will reload once).',
        }),
        el('button', {
          class: 'hbtn',
          text: '⤓ Load the newest version',
          onclick: () => {
            closeDialog();
            callbacks.onReloadBuild?.();
          },
        }),
        el('div', { class: 'row', style: 'margin-top:12px;' }, [
          el('button', { class: 'hbtn', text: 'Close', onclick: () => closeDialog() }),
          el('button', {
            class: 'hbtn',
            text: 'Save',
            'data-testid': 'bt-llm-save',
            onclick: () => {
              const saved = { enabled: enable.checked, apiKey: key.value.trim() };
              closeDialog();
              callbacks.onSaveLlmConfig?.(saved);
              showToast(
                saved.enabled && saved.apiKey
                  ? 'Saved — summaries will get nicer as they load.'
                  : 'Saved. Summaries are made privately on your device.'
              );
            },
          }),
        ]),
      ])
    );
    scrim.addEventListener('click', (e) => e.target === scrim && closeDialog());
    ui.panel.appendChild(scrim);
    ui.panel.classList.add('awake');
  }

  // ---------------------------------------------------------------------------
  // Toasts (also used for the "writing in a cancelled branch" warning)
  // ---------------------------------------------------------------------------

  function showToast(text, { actionLabel, onAction, sticky = false, warn = false, key } = {}) {
    if (key) ui.toasts.querySelector(`[data-key="${key}"]`)?.remove();
    const toast = el('div', { class: 'toast' + (warn ? ' warn' : '') });
    if (key) toast.setAttribute('data-key', key);
    toast.appendChild(el('span', { text, style: 'flex:1 1 auto;' }));
    if (actionLabel) {
      toast.appendChild(
        el('button', {
          class: 'hbtn',
          text: actionLabel,
          onclick: () => {
            toast.remove();
            settleAwake();
            onAction?.();
          },
        })
      );
    }
    toast.appendChild(
      el('button', { class: 'cbtn', text: '✕', 'aria-label': 'Dismiss', onclick: () => { toast.remove(); settleAwake(); } })
    );
    ui.toasts.appendChild(toast);
    ui.panel.classList.add('awake');
    if (!sticky) setTimeout(() => { toast.remove(); settleAwake(); }, 6000);
    return toast;
  }

  const dismissToast = (key) => {
    ui.toasts.querySelector(`[data-key="${key}"]`)?.remove();
    settleAwake();
  };

  function settleAwake() {
    if (!ui.toasts.childElementCount && !ui.panel.querySelector('.dialog-scrim')) {
      ui.panel.classList.remove('awake');
    }
  }

  // ---------------------------------------------------------------------------
  // Pan / zoom / centering
  // ---------------------------------------------------------------------------

  function applyTransform(animate = true) {
    ui.canvas.classList.toggle('no-anim', !animate);
    ui.canvas.style.transform = `translate(${view.tx}px, ${view.ty}px) scale(${view.scale})`;
  }

  function centerOn(nodeId, { animate = true } = {}) {
    const p = positions.get(nodeId);
    if (!p) return;
    const vp = ui.viewport.getBoundingClientRect();
    view.tx = vp.width / 2 - (p.x + p.w / 2) * view.scale;
    view.ty = vp.height * 0.32 - (p.y + p.h / 2) * view.scale;
    applyTransform(animate);
  }

  function setupPanZoom() {
    let drag = null;
    ui.viewport.addEventListener('pointerdown', (e) => {
      if (e.target.closest('.card, .zoombar, .toast')) return;
      drag = { x: e.clientX, y: e.clientY, tx: view.tx, ty: view.ty };
      ui.viewport.classList.add('dragging');
      ui.viewport.setPointerCapture(e.pointerId);
    });
    ui.viewport.addEventListener('pointermove', (e) => {
      if (!drag) return;
      view.tx = drag.tx + (e.clientX - drag.x);
      view.ty = drag.ty + (e.clientY - drag.y);
      applyTransform(false);
    });
    const endDrag = () => {
      drag = null;
      ui.viewport.classList.remove('dragging');
    };
    ui.viewport.addEventListener('pointerup', endDrag);
    ui.viewport.addEventListener('pointercancel', endDrag);
    ui.viewport.addEventListener(
      'wheel',
      (e) => {
        // An unfolded message scrolls inside its own card — don't pan then.
        if (e.target.closest && e.target.closest('.body.full, .leafctx.full')) return;
        e.preventDefault();
        view.tx -= e.shiftKey ? e.deltaY : e.deltaX;
        view.ty -= e.shiftKey ? 0 : e.deltaY;
        applyTransform(false);
      },
      { passive: false }
    );
    const zoom = (f) => {
      view.scale = Math.min(1.6, Math.max(0.4, view.scale * f));
      applyTransform(true);
    };
    ui.zoomIn.addEventListener('click', () => zoom(1.2));
    ui.zoomOut.addEventListener('click', () => zoom(1 / 1.2));
    ui.zoomFit.addEventListener('click', () => {
      view.scale = 1;
      view.tx = 8;
      view.ty = 8;
      applyTransform(true);
    });
  }

  // ---------------------------------------------------------------------------
  // Public API
  // ---------------------------------------------------------------------------

  function init(cbs) {
    callbacks = cbs || {};
    if (host) return;
    host = document.createElement('div');
    host.id = 'branchtree-host';
    root = host.attachShadow({ mode: 'open' });
    (document.body || document.documentElement).appendChild(host);

    const style = document.createElement('style');
    style.textContent = CSS;
    root.appendChild(style);

    ui.panel = el('div', { class: 'panel', 'data-testid': 'bt-panel' });
    ui.pill = el('div', {
      class: 'pill hidden',
      title: 'Open your conversation map',
      text: '🌳',
      onclick: () => setCollapsed(false),
    });

    // One switch that flips between Focus and Unfold-all (its label shows the
    // action it will do next).
    ui.focusToggle = el('button', {
      class: 'hbtn',
      onclick: () => {
        const folding = view.focusMode || !!view.focusNodeId;
        if (folding) {
          view.focusMode = false;
          view.focusNodeId = null;
          view.autoFocusArmed = false; // user chose to unfold — don't re-fold right away
        } else {
          view.focusMode = true;
          view.focusNodeId = null;
        }
        renderTree();
      },
    });
    ui.stashBtn = el('button', {
      class: 'hbtn hidden',
      text: 'Stashed (0)',
      title: 'Branches you cancelled',
      onclick: () => {
        view.stashOpen = !view.stashOpen;
        renderTree();
      },
    });
    const overviewBtn = el('button', {
      class: 'hbtn',
      text: '📋',
      title: 'Overview: the topics, what you brought up, and what the model added on this branch',
      'aria-label': 'Branch overview',
      onclick: () => openOverview(),
    });
    const refreshBtn = el('button', {
      class: 'hbtn',
      text: '🔄',
      title: 'Rebuild the map from what’s on the page now (no page reload)',
      'aria-label': 'Rebuild the map',
      onclick: () => callbacks.onRebuildMap?.(),
    });
    const deleteBtn = el('button', {
      class: 'hbtn',
      text: '🗑',
      title: 'Saved maps — see and delete your stored conversation maps',
      'aria-label': 'Saved maps',
      onclick: () => openSavedMaps(),
    });
    ui.aiBtn = el('button', {
      class: 'hbtn',
      text: '🤖 AI',
      title: 'Turn AI summaries on or off (needs your OpenAI key)',
      onclick: () => onAiToggleClick(),
    });
    const settingsBtn = el('button', {
      class: 'hbtn',
      text: '⚙',
      title: 'Map settings',
      'aria-label': 'Map settings',
      onclick: () => openSettings(),
    });
    const collapseBtn = el('button', {
      class: 'hbtn',
      text: '—',
      title: 'Tuck the map away',
      'aria-label': 'Minimise the map',
      onclick: () => setCollapsed(true),
    });

    const header = el('div', { class: 'header' }, [
      el('span', { class: 'title', text: '🌳 Map' }),
      ui.focusToggle,
      ui.stashBtn,
      overviewBtn,
      ui.aiBtn,
      refreshBtn,
      deleteBtn,
      settingsBtn,
      collapseBtn,
    ]);

    ui.canvas = el('div', { class: 'canvas' });
    ui.edges = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    ui.edges.setAttribute('class', 'edges');
    ui.canvas.appendChild(ui.edges);
    ui.empty = el('div', {
      class: 'empty',
      text: 'Your conversation map will grow here as you chat. Edit a message or retry a reply to grow a new branch.',
    });
    ui.zoomIn = el('button', { text: '+', title: 'Zoom in' });
    ui.zoomOut = el('button', { text: '−', title: 'Zoom out' });
    ui.zoomFit = el('button', { text: '⌂', title: 'Back to the top' });
    const zoombar = el('div', { class: 'zoombar' }, [ui.zoomOut, ui.zoomIn, ui.zoomFit]);
    ui.viewport = el('div', { class: 'viewport' }, [ui.canvas, ui.empty, zoombar]);

    ui.stash = el('div', { class: 'stash hidden', 'data-testid': 'bt-stash' });
    ui.toasts = el('div', { class: 'toasts' });

    ui.panel.appendChild(header);
    ui.panel.appendChild(ui.viewport);
    ui.panel.appendChild(ui.stash);
    ui.panel.appendChild(ui.toasts);
    ui.nodeMenu = el('div', { class: 'node-menu hidden', 'data-testid': 'bt-node-menu' });
    root.appendChild(ui.panel);
    root.appendChild(ui.nodeMenu);
    root.appendChild(ui.pill);

    setupPanZoom();
    applyTransform(false);
  }

  function setCollapsed(collapsed) {
    view.collapsed = collapsed;
    ui.panel.classList.toggle('hidden', collapsed);
    ui.pill.classList.toggle('hidden', !collapsed);
    callbacks.onUiState?.({ collapsed });
    if (!collapsed) renderTree();
  }

  /** Re-render from a fresh state. Auto-enables focus mode past the leaf threshold. */
  function render(state) {
    currentState = state;
    if (!view.focusMode && !view.focusNodeId) {
      if (tooManyLeaves(state)) {
        if (view.autoFocusArmed) {
          view.focusMode = true;
          view.autoFocusArmed = false;
          showToast('Lots of paths are open — showing just where you are. “Unfold all” brings everything back.', { key: 'autofocus' });
        }
      } else {
        view.autoFocusArmed = true;
      }
    }
    renderTree();
  }

  /** Click-to-center: focus folding around nodeId + smooth centering. */
  function focusOn(nodeId) {
    view.focusNodeId = nodeId;
    view.focusMode = false;
    renderTree();
    centerOn(nodeId);
  }

  BT.overlay = {
    init,
    render,
    focusOn,
    centerOn,
    setCollapsed,
    showToast,
    dismissToast,
    confirmCancel,
    get view() {
      return view;
    },
  };
})();
