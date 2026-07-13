// Local, extractive context engine. Everything here is plain string work —
// keyword frequency, first sentences, fork positions. No model calls, no
// network: the paragraphs are assembled from text already on the page.
//
// Three composers share the same ingredients:
//  - nodeContext(node)     → the per-node prompt↔context toggle body
//  - branchContext(leaf)   → the paragraph at the end of every branch
//  - foldedContext(node)   → a folded sibling's body, describing its hidden subtree

(() => {
  'use strict';
  const BT = (globalThis.BranchTree = globalThis.BranchTree || {});
  const T = () => BT.tree;

  const PLATFORM_NAMES = { chatgpt: 'ChatGPT', claude: 'Claude', grok: 'Grok' };

  const STOPWORDS = new Set(
    ('the a an and or but if then of to in on for with about as is are was were be been being ' +
      'this that these those it its i you he she we they them my your our their what which who ' +
      'how when where why can could should would will shall may might must do does did not no ' +
      'yes so at by from up down out over under again more most some such only own same than ' +
      'too very just also there here have has had please make let get got want need like know ' +
      'think tell give really thanks thank okay')
      .split(' ')
  );

  const clean = (t) =>
    (t || '')
      .replace(/```[\s\S]*?```/g, ' ') // fenced code
      .replace(/[`*_#>|]+/g, ' ') // markdown noise
      .replace(/\s+/g, ' ')
      .trim();

  const trunc = (t, n) => {
    const s = clean(t);
    return s.length > n ? s.slice(0, n).replace(/\s+\S*$/, '') + '…' : s;
  };

  function keywords(texts, limit = 3) {
    const freq = {};
    for (const t of texts) {
      for (const w of (clean(t).toLowerCase().match(/[\p{L}][\p{L}'-]{3,}/gu) || [])) {
        if (!STOPWORDS.has(w)) freq[w] = (freq[w] || 0) + 1;
      }
    }
    return Object.entries(freq)
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, limit)
      .map(([w]) => w);
  }

  /** First sentence of a text, capped — the most quotable extract. */
  function firstSentence(text, max = 110) {
    const s = clean(text);
    const m = s.match(/^.{15,}?[.!?](?=\s|$)/);
    return trunc(m ? m[0] : s, max);
  }

  function timeAgo(ts) {
    if (!ts) return '';
    const s = Math.floor((Date.now() - ts) / 1000);
    if (s < 60) return 'just now';
    if (s < 3600) return `${Math.floor(s / 60)} min ago`;
    if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
    return `${Math.floor(s / 86400)} d ago`;
  }

  const speaker = (state, node) =>
    node.role === 'user' ? 'you' : PLATFORM_NAMES[state.platform] || 'the assistant';

  /**
   * Deepest fork at or above nodeId: the point where this line last split.
   * @returns {null | {node, step, option, of}} step is 1-based along the path.
   */
  function forkAbove(state, nodeId) {
    const path = T().pathToNode(state, nodeId);
    for (let i = path.length - 1; i >= 0; i--) {
      const siblings = T().childrenOf(state, path[i].parentId);
      if (siblings.length > 1) {
        return {
          node: path[i],
          step: i + 1,
          option: siblings.findIndex((s) => s.id === path[i].id) + 1,
          of: siblings.length,
        };
      }
    }
    return null;
  }

  function forkPhrase(state, fork) {
    const what =
      fork.node.role === 'user'
        ? `you tried a different message: “${trunc(fork.node.text, 70)}”`
        : `the answer was redone`;
    return `It split off at step ${fork.step} (path ${fork.option} of ${fork.of}), where ${what}.`;
  }

  /**
   * Short one-line name for a branch — used in the Stashed list. Describes
   * the branch *starting at* nodeId (its first user message), not the whole
   * conversation, so a mid-tree branch is recognisable.
   */
  function branchLabel(state, nodeId) {
    const queue = [nodeId];
    while (queue.length) {
      const n = state.nodes[queue.shift()];
      if (!n) continue;
      if (n.role === 'user') return trunc(n.text, 60);
      for (const c of T().childrenOf(state, n.id)) queue.push(c.id);
    }
    return trunc(state.nodes[nodeId]?.text || 'branch', 60);
  }

  /**
   * The per-node context paragraph (prompt↔context toggle): what this single
   * message is, in plain words, and where it sits.
   */
  function nodeContext(state, nodeId) {
    const node = state.nodes[nodeId];
    if (!node) return '';
    const path = T().pathToNode(state, nodeId);
    const kids = T().childrenOf(state, nodeId);
    const kw = keywords([node.text]);
    const parts = [];
    parts.push(
      node.role === 'user'
        ? `Step ${path.length} — something you wrote${kw.length ? `, about ${kw.join(', ')}` : ''}: “${firstSentence(node.text)}”`
        : `Step ${path.length} — a reply from ${speaker(state, node) === 'you' ? 'the assistant' : speaker(state, node)}${kw.length ? ` about ${kw.join(', ')}` : ''}. It starts: “${firstSentence(node.text)}”`
    );
    if (kids.length > 1) parts.push(`The conversation splits into ${kids.length} paths right after this.`);
    return parts.join(' ');
  }

  /**
   * The end-of-branch paragraph: what the branch is about, where it split off,
   * and where it left off — enough to pick the thread back up.
   */
  function branchContext(state, leafId) {
    const path = T().pathToNode(state, leafId);
    if (path.length === 0) return '';
    const last = path[path.length - 1];
    const kw = keywords(path.map((n) => n.text));
    const parts = [];
    if (kw.length) parts.push(`This thread is about ${kw.join(', ')}.`);

    const fork = forkAbove(state, leafId);
    if (fork) parts.push(forkPhrase(state, fork));
    else parts.push(`It's the main line of this conversation — no splits above it.`);

    parts.push(
      last.role === 'assistant'
        ? `It left off with ${speaker(state, last)}'s reply: “${firstSentence(last.text)}”`
        : `It left off with your message: “${firstSentence(last.text)}” — no reply yet.`
    );
    parts.push(`${path.length} step${path.length === 1 ? '' : 's'} · last active ${timeAgo(last.lastSeenAt || last.createdAt)}.`);
    return parts.join(' ');
  }

  /**
   * Body for a folded sibling: summarizes what its now-hidden subtree
   * contains, so a collapsed path still tells you what's down there.
   */
  function foldedContext(state, nodeId) {
    const node = state.nodes[nodeId];
    if (!node) return '';
    const below = T().descendantIds(state, nodeId);
    const texts = [node.text, ...below.map((id) => state.nodes[id].text)];
    const endings = [nodeId, ...below].filter((id) => T().isLeaf(state, id)).length;
    const kw = keywords(texts);
    const parts = [];
    parts.push(`A path${kw.length ? ` about ${kw.join(', ')}` : ''}, starting: “${firstSentence(node.text, 80)}”`);
    if (below.length > 0) {
      parts.push(
        `${below.length} more step${below.length === 1 ? '' : 's'} tucked away` +
          (endings > 1 ? `, ending ${endings} different ways.` : '.')
      );
    } else {
      parts.push('Nothing further down this path yet.');
    }
    return parts.join(' ');
  }

  BT.heuristics = {
    PLATFORM_NAMES,
    keywords,
    firstSentence,
    trunc,
    timeAgo,
    forkAbove,
    branchLabel,
    nodeContext,
    branchContext,
    foldedContext,
  };
})();
