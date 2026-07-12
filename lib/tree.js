// Branch tree construction.
//
// A conversation is a tree rooted at the virtual node 'root'. Each snapshot
// from a content script is the currently-visible linear thread. We walk the
// snapshot down the stored tree: messages that match an existing child reuse
// that node; a message that differs at some position becomes a *sibling* —
// which is exactly what happens on the sites when you edit a prompt or
// regenerate a response. The walked path becomes the branch that is currently
// active on the page.

export const normalize = (t) => (t || '').replace(/\s+/g, ' ').trim();

// Transient UI states the sites render inside an assistant message slot while
// the model works ("Thinking", "Searching the web…"). These are status
// indicators, not messages, and must never become tree nodes.
// Bounded on purpose: a status line is one short phrase. Unbounded wildcards
// here once swallowed a whole reply that happened to start with "Thought for".
export const TRANSIENT_RE =
  /^(?:thinking(?: longer[^\n.…]{0,40})?|thought for [^\n.…]{0,40}|reasoning|analyzing|searching(?: the web)?|browsing|researching|working|generating|drafting|reading)[.…\s]*$/i;

export const isTransient = (role, text) => {
  const norm = normalize(text);
  return role === 'assistant' && norm.length < 80 && TRANSIENT_RE.test(norm);
};

export function childrenOf(state, parentId) {
  return Object.values(state.nodes).filter((n) => n.parentId === parentId);
}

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

/**
 * Merge a snapshot (array of {role, text}) into the tree.
 * Mutates `state`; sets `state.activePath`.
 * @returns {string[]} ids of nodes that were created or whose text changed.
 */
export function integrateSnapshot(state, messages) {
  const dirty = [];
  let parentId = 'root';
  const path = [];

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    const norm = normalize(msg.text);
    if (!norm || isTransient(msg.role, norm)) continue;

    const siblings = childrenOf(state, parentId).filter((n) => n.role === msg.role);
    let node = siblings.find((n) => normalize(n.text) === norm);

    // The same reply can be captured with or without a meta prefix (e.g. a
    // thought-process block), depending on when and how well it was stripped.
    // If one version ends with the other, they are the same message — merge,
    // keeping the cleaner (shorter) text instead of branching.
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
    if (!node && msg.role === 'assistant' && i === messages.length - 1) {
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
        claims: [],
      };
      state.nodes[node.id] = node;
      dirty.push(node.id);
    }

    node.lastSeenAt = Date.now();
    path.push(node.id);
    parentId = node.id;
  }

  state.activePath = path;
  return dirty;
}

// Platforms whose threads strictly alternate user → assistant. On these, any
// stored structure that violates alternation can only be a capture artifact
// (e.g. a snapshot taken while an "edit message" box replaced the user turn).
export const STRICT_ALTERNATION = new Set(['chatgpt']);

/** Valid snapshot for a strict-alternation platform: user, assistant, user… */
export function violatesAlternation(platform, messages) {
  if (!STRICT_ALTERNATION.has(platform)) return false;
  return messages.some((m, i) => m.role !== (i % 2 === 0 ? 'user' : 'assistant'));
}

/**
 * Self-healing pass for artifacts created by mid-transition snapshots
 * (captured while the site was re-rendering during a branch switch, while
 * the model was thinking, or while an edit box replaced a user turn).
 * Removes:
 *  - transient placeholder nodes ("Thinking", "Searching…") — any platform;
 *  - on strict-alternation platforms (ChatGPT), any node that breaks
 *    alternation: same role as its parent, or an assistant reply directly
 *    under the root — the signature of a reply attached at the wrong depth.
 * Children of a removed node are reattached to its parent.
 * @returns {boolean} whether anything was removed.
 */
export function pruneArtifacts(state, platform) {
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
  return any;
}
