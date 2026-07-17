// Branch tree construction (ported from dev0's lib/tree.js).
//
// A conversation is a tree rooted at the virtual node 'root'. Each snapshot of
// the page is the currently-visible linear thread. We walk the snapshot down
// the stored tree: messages that match an existing child reuse that node; a
// message that differs at some position becomes a *sibling* — which is exactly
// what happens on the sites when you edit a prompt or regenerate a response.
// The walked path becomes the branch currently active on the page.
//
// Content scripts can't use ES modules, so everything hangs off a shared
// namespace: globalThis.BranchTree.

(() => {
  'use strict';
  const BT = (globalThis.BranchTree = globalThis.BranchTree || {});

  const normalize = (t) => (t || '').replace(/\s+/g, ' ').trim();

  // Transient UI states the sites render inside an assistant message slot
  // while the model works ("Thinking", "Searching the web…"). These are status
  // indicators, not messages, and must never become tree nodes.
  // Bounded on purpose: a status line is one short phrase. Unbounded wildcards
  // here once swallowed a whole reply that happened to start with "Thought for".
  const TRANSIENT_RE =
    /^(?:thinking(?: longer[^\n.…]{0,40})?|thought for [^\n.…]{0,40}|reasoning|analyzing|searching(?: the web)?|browsing|researching|working|generating|drafting|reading)[.…\s]*$/i;

  const isTransient = (role, text) => {
    const norm = normalize(text);
    return role === 'assistant' && norm.length < 80 && TRANSIENT_RE.test(norm);
  };

  function childrenOf(state, parentId) {
    return Object.values(state.nodes)
      .filter((n) => n.parentId === parentId)
      .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
  }

  /** Path of node objects from the first real message down to nodeId, inclusive. */
  function pathToNode(state, nodeId) {
    const path = [];
    let cur = state.nodes[nodeId];
    while (cur) {
      path.unshift(cur);
      cur = state.nodes[cur.parentId];
    }
    return path;
  }

  /** Ids of all descendants of nodeId (not including nodeId itself). */
  function descendantIds(state, nodeId) {
    const out = [];
    const stack = [nodeId];
    while (stack.length) {
      for (const child of childrenOf(state, stack.pop())) {
        out.push(child.id);
        stack.push(child.id);
      }
    }
    return out;
  }

  const isLeaf = (state, nodeId) => childrenOf(state, nodeId).length === 0;

  const newNodeId = () =>
    'n_' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36);

  /** True when `a` and `b` look like two snapshots of the same streaming reply. */
  function isStreamingUpdate(a, b) {
    const na = normalize(a);
    const nb = normalize(b);
    const min = Math.min(na.length, nb.length);
    if (min < 24) return false;
    return na.slice(0, min) === nb.slice(0, min);
  }

  /** Same message? (tolerates assistant meta-stripping variance) */
  function sameText(node, role, norm) {
    if (node.role !== role) return false;
    const old = normalize(node.text);
    if (old === norm) return true;
    if (role !== 'assistant') return false;
    if (Math.min(old.length, norm.length) < 24) return false;
    return old.endsWith(norm) || norm.endsWith(old);
  }

  /** How many of `messages` (from index 0) match walking down from `startId`. */
  function matchRunFrom(state, startId, messages) {
    let run = 0;
    let cur = state.nodes[startId];
    while (cur && run < messages.length) {
      const m = messages[run];
      if (!sameText(cur, m.role, normalize(m.text))) break;
      run++;
      if (run >= messages.length) break;
      const next = childrenOf(state, cur.id).find((c) =>
        sameText(c, messages[run].role, normalize(messages[run].text))
      );
      if (!next) break;
      cur = next;
    }
    return run;
  }

  /**
   * Where does this visible thread belong?
   *
   * Sites lazy-load / virtualize long conversations: what's on screen is a
   * SLICE of the real path (usually the tail), not the whole thing. Walking a
   * slice from 'root' fabricates a second root chain — the "multiple roots"
   * corruption. So: if the first visible message isn't a root child, look for
   * it elsewhere in the tree and anchor there.
   *
   * @returns {string} the parentId to integrate the first message under.
   */
  function findAnchor(state, messages) {
    if (messages.length === 0) return 'root';
    const first = messages[0];
    const norm = normalize(first.text);

    // Normal case: the thread starts at a known beginning (or the tree is new).
    const rootKids = childrenOf(state, 'root');
    if (rootKids.length === 0) return 'root';
    if (rootKids.some((n) => sameText(n, first.role, norm))) return 'root';

    // The slice starts mid-conversation. Find the best place it continues from:
    // the candidate whose chain matches the most of what we can see.
    let best = null;
    for (const node of Object.values(state.nodes)) {
      if (!sameText(node, first.role, norm)) continue;
      const run = matchRunFrom(state, node.id, messages);
      if (!best || run > best.run) best = { node, run };
    }
    if (best) return best.node.parentId;

    // Unknown fragment (first time seeing this part). Let it land under root
    // for now; stitchFragments() merges it once the connecting turns appear.
    return 'root';
  }

  /**
   * Merge duplicate chains created by out-of-order slices.
   *
   * A fragment captured before its parent turns were visible sits under 'root'.
   * Once the fuller thread arrives, the same message exists twice: once as that
   * orphan root child, once in its rightful place. Fold the orphan into the
   * real node (re-parenting its children) and delete it.
   *
   * A genuine root sibling (the user edited the FIRST message) is never merged,
   * because its text exists nowhere deeper in the tree.
   * @returns {boolean} whether anything was merged.
   */
  function stitchFragments(state) {
    let merged = false;
    let again = true;
    while (again) {
      again = false;
      for (const orphan of childrenOf(state, 'root')) {
        const norm = normalize(orphan.text);
        // Is this same message also present deeper in the tree?
        const twin = Object.values(state.nodes).find(
          (n) =>
            n.id !== orphan.id &&
            n.parentId !== 'root' &&
            sameText(n, orphan.role, norm) &&
            !isDescendantOf(state, n.id, orphan.id)
        );
        if (!twin || !safeToMerge(state, orphan, twin)) continue;
        absorb(state, orphan, twin);
        again = true;
        merged = true;
        break;
      }
    }
    if (merged) state.activePath = (state.activePath || []).filter((id) => state.nodes[id]);
    return merged;
  }

  /**
   * Guard against eating a REAL first message that merely repeats later on
   * ("ok", "yes", "continue"). A root child is only treated as a stray
   * fragment when the evidence is strong: distinctive text, or a continuation
   * that also matches the twin's.
   */
  function safeToMerge(state, orphan, twin) {
    if (normalize(orphan.text).length >= 40) return true; // distinctive enough
    const oKids = childrenOf(state, orphan.id);
    if (oKids.length === 0) return false; // short and alone — too ambiguous
    const tKids = childrenOf(state, twin.id);
    return oKids.some((o) => tKids.some((t) => sameText(t, o.role, normalize(o.text))));
  }

  const isDescendantOf = (state, id, ancestorId) => {
    let cur = state.nodes[id];
    while (cur) {
      if (cur.parentId === ancestorId) return true;
      cur = state.nodes[cur.parentId];
    }
    return false;
  };

  /** Fold `dup`'s subtree into `keep` (same message), then delete `dup`. */
  function absorb(state, dup, keep) {
    for (const child of childrenOf(state, dup.id)) {
      const twin = childrenOf(state, keep.id).find((c) =>
        sameText(c, child.role, normalize(child.text))
      );
      if (twin) absorb(state, child, twin); // identical continuation — merge deeper
      else child.parentId = keep.id; // genuinely different continuation — reattach
    }
    delete state.nodes[dup.id];
  }

  /**
   * Merge a snapshot (array of {role, text}) into the tree.
   * Mutates `state`; sets `state.activePath`.
   * @returns {string[]} ids of nodes that were created or whose text changed.
   */
  function integrateSnapshot(state, messages) {
    const dirty = [];
    const clean = messages.filter(
      (m) => normalize(m.text) && !isTransient(m.role, normalize(m.text))
    );
    // Anchor the slice instead of assuming it starts at the conversation's top.
    let parentId = findAnchor(state, clean);
    const anchorPath = [];
    if (parentId !== 'root') {
      // The visible slice continues an existing chain — record the hidden part
      // above it so activePath stays a true root→leaf path.
      let cur = state.nodes[parentId];
      while (cur) {
        anchorPath.unshift(cur.id);
        cur = state.nodes[cur.parentId];
      }
    }
    const path = [...anchorPath];

    for (let i = 0; i < clean.length; i++) {
      const msg = clean[i];
      const norm = normalize(msg.text);

      const siblings = childrenOf(state, parentId).filter((n) => n.role === msg.role);
      let node = siblings.find((n) => normalize(n.text) === norm);

      // The same reply can be captured with or without a meta prefix (e.g. a
      // thought-process block), depending on when and how well it was
      // stripped. If one version ends with the other, they are the same
      // message — merge, keeping the cleaner (shorter) text.
      if (!node && msg.role === 'assistant') {
        node = siblings.find((n) => {
          const old = normalize(n.text);
          if (old === norm || Math.min(old.length, norm.length) < 24) return false;
          return old.endsWith(norm) || norm.endsWith(old);
        });
        if (node && normalize(node.text).endsWith(norm)) {
          node.text = msg.text; // incoming is the cleaner version — adopt it
          dirty.push(node.id);
        }
      }

      // A still-streaming assistant reply grows between snapshots; match it to
      // the sibling it extends instead of creating a bogus branch per snapshot.
      if (!node && msg.role === 'assistant' && i === clean.length - 1) {
        node = siblings.find((n) => isStreamingUpdate(n.text, msg.text));
        if (node && norm.length > normalize(node.text).length) {
          node.text = msg.text;
          dirty.push(node.id);
        }
      }

      if (!node) {
        node = {
          id: newNodeId(),
          parentId,
          role: msg.role,
          text: msg.text,
          createdAt: Date.now(),
        };
        state.nodes[node.id] = node;
        dirty.push(node.id);
      }

      node.lastSeenAt = Date.now();
      path.push(node.id);
      parentId = node.id;
    }

    state.activePath = path;
    // A slice seen before its parents may have landed under 'root' earlier —
    // now that more of the thread is known, fold those fragments into place.
    if (stitchFragments(state)) {
      state.activePath = path.filter((id) => state.nodes[id]);
    }
    return dirty.filter((id) => state.nodes[id]);
  }

  // Platforms whose threads strictly alternate user → assistant. On these, any
  // stored structure that violates alternation can only be a capture artifact
  // (e.g. a snapshot taken while an "edit message" box replaced the user turn).
  const STRICT_ALTERNATION = new Set(['chatgpt']);

  /** Valid snapshot for a strict-alternation platform: user, assistant, user… */
  function violatesAlternation(platform, messages) {
    if (!STRICT_ALTERNATION.has(platform)) return false;
    return messages.some((m, i) => m.role !== (i % 2 === 0 ? 'user' : 'assistant'));
  }

  /**
   * Self-healing pass for artifacts created by mid-transition snapshots.
   * Removes transient placeholder nodes and, on strict-alternation platforms,
   * nodes that break alternation. Children of a removed node are reattached to
   * its parent. Also drops stash flags whose node vanished.
   * @returns {boolean} whether anything was removed.
   */
  function pruneArtifacts(state, platform) {
    const strict = STRICT_ALTERNATION.has(platform);
    let any = false;
    let removed = true;
    while (removed) {
      removed = false;
      for (const node of Object.values(state.nodes)) {
        const parent = state.nodes[node.parentId];
        const badPlaceholder = isTransient(node.role, node.text);
        const badStructure =
          strict &&
          ((parent && node.role === parent.role) ||
            (node.parentId === 'root' && node.role === 'assistant'));
        if (badPlaceholder || badStructure) {
          for (const child of childrenOf(state, node.id)) child.parentId = node.parentId;
          delete state.nodes[node.id];
          any = true;
          removed = true;
        }
      }
    }
    if (any) {
      state.activePath = (state.activePath || []).filter((id) => state.nodes[id]);
    }
    for (const id of Object.keys(state.stashed || {})) {
      if (!state.nodes[id]) delete state.stashed[id];
    }
    return any;
  }

  // ---------------------------------------------------------------------------
  // Stashed ("Cancelled") branches — a persisted data flag, unlike focus mode's
  // view-only folding. Map-only: never touches the chat on the website.
  // ---------------------------------------------------------------------------

  function stashBranch(state, nodeId) {
    if (!state.nodes[nodeId]) return;
    state.stashed = state.stashed || {};
    state.stashed[nodeId] = { at: Date.now() };
  }

  function restoreBranch(state, nodeId) {
    if (state.stashed) delete state.stashed[nodeId];
  }

  /** Ids that carry the stash flag themselves. */
  const stashedRootIds = (state) => Object.keys(state.stashed || {});

  /** True when nodeId is stashed or sits under a stashed ancestor. */
  function isStashed(state, nodeId) {
    if (!state.stashed) return false;
    let cur = state.nodes[nodeId];
    while (cur) {
      if (state.stashed[cur.id]) return true;
      cur = state.nodes[cur.parentId];
    }
    return false;
  }

  /**
   * New content must never be invisible: when freshly created nodes sit under
   * a stashed ancestor, that whole chain of stash flags is lifted.
   * @returns {string[]} ids whose stash flag was removed.
   */
  function autoRestoreForNewNodes(state, newNodeIds) {
    const restored = [];
    for (const id of newNodeIds) {
      let cur = state.nodes[id];
      while (cur) {
        if (state.stashed?.[cur.id]) {
          delete state.stashed[cur.id];
          restored.push(cur.id);
        }
        cur = state.nodes[cur.parentId];
      }
    }
    return restored;
  }

  BT.tree = {
    normalize,
    isTransient,
    childrenOf,
    pathToNode,
    descendantIds,
    isLeaf,
    integrateSnapshot,
    stitchFragments,
    findAnchor,
    violatesAlternation,
    pruneArtifacts,
    stashBranch,
    restoreBranch,
    stashedRootIds,
    isStashed,
    autoRestoreForNewNodes,
  };
})();
