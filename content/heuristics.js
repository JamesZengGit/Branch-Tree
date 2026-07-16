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

  function countWords(texts) {
    const freq = {};
    for (const t of texts) {
      for (const w of (clean(t).toLowerCase().match(/[\p{L}][\p{L}'-]{3,}/gu) || [])) {
        if (!STOPWORDS.has(w)) freq[w] = (freq[w] || 0) + 1;
      }
    }
    return freq;
  }

  function keywords(texts, limit = 3) {
    const freq = countWords(texts);
    return Object.entries(freq)
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, limit)
      .map(([w]) => w);
  }

  /**
   * Words that make one branch different from its siblings: frequent here,
   * rare over there. This is what tells five "resume" branches apart when
   * every one of them mentions "resume".
   */
  function distinctiveKeywords(ownTexts, siblingTexts, limit = 3) {
    const own = countWords(ownTexts);
    const sib = countWords(siblingTexts);
    return Object.entries(own)
      .map(([w, f]) => [w, f / (1 + (sib[w] || 0)), f])
      .sort((a, b) => b[1] - a[1] || b[2] - a[2] || a[0].localeCompare(b[0]))
      .slice(0, limit)
      .map(([w]) => w);
  }

  const subtreeTexts = (state, id) => [
    state.nodes[id]?.text || '',
    ...T().descendantIds(state, id).map((d) => state.nodes[d].text),
  ];

  /** Sibling nodes of `nodeId` at its fork (other children of its parent). */
  const siblingsOf = (state, nodeId) =>
    T()
      .childrenOf(state, state.nodes[nodeId]?.parentId)
      .filter((s) => s.id !== nodeId);

  /** First sentence of a text, capped — the most quotable extract. */
  function firstSentence(text, max = 110) {
    const s = clean(text);
    const m = s.match(/^.{15,}?[.!?](?=\s|$)/);
    return trunc(m ? m[0] : s, max);
  }

  /**
   * The most representative line of a message. For a user message the real
   * ask is usually a question near the end (long prompts open with role /
   * context preamble like "Your role: a friend with decades of experience…"),
   * so we prefer the last question; for a reply, the opening sentence is the
   * point. This is what stops summaries from quoting boilerplate preambles.
   */
  function keyLine(text, role, max = 95) {
    const s = clean(text);
    if (!s) return '';
    const sentences = s.match(/[^.!?]+[.!?]+/g) || [s];
    if (role === 'user') {
      const q = [...sentences].reverse().find((x) => x.includes('?'));
      const pick = q || sentences[sentences.length - 1] || s;
      return trunc(pick.trim(), max);
    }
    return firstSentence(text, max);
  }

  /**
   * Break an information-dense message into a few key points. Prefers the
   * message's own structure — markdown bullets, numbered items, headings, or
   * "**Bold:** …" leads — and falls back to its top sentences. Parses the RAW
   * text (before clean(), which strips markdown and collapses newlines).
   */
  function keyPoints(text, maxPoints = 4) {
    const items = [];
    for (const line of (text || '').split(/\r?\n+/)) {
      const li = line.match(/^\s*(?:[-*•·]|\d+[.)])\s+(.+)/); // - / * / • / 1. / 1)
      const hd = line.match(/^\s*#{1,6}\s+(.+)/); // markdown heading
      const bold = line.match(/^\s*\*\*(.+?)\*\*\s*[:：-]?\s*(.*)$/); // **Lead:** rest
      if (li) items.push(clean(li[1]));
      else if (hd) items.push(clean(hd[1]));
      else if (bold) items.push(clean(bold[1] + (bold[2] ? ': ' + bold[2] : '')));
    }
    let pts = items.filter(Boolean);
    if (pts.length < 2) {
      const s = clean(text);
      pts = (s.match(/[^.!?]+[.!?]+/g) || (s ? [s] : [])).map((x) => x.trim());
    }
    return pts.map((p) => trunc(p, 85)).filter(Boolean).slice(0, maxPoints);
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
    const kids = T().childrenOf(state, nodeId);
    const splitNote = kids.length > 1 ? `\nSplits into ${kids.length} paths here.` : '';
    const body = clean(node.text);

    // Short message → a single plain line.
    if (body.length <= 180) {
      const s =
        node.role === 'user'
          ? `You asked: “${keyLine(node.text, 'user')}”`
          : `${PLATFORM_NAMES[state.platform] || 'The reply'} answered: “${keyLine(node.text, 'assistant')}”`;
      return s + splitNote.replace('\n', ' ');
    }

    // Dense message → a short bulleted list of key points, scaled to length.
    const cap = body.length > 900 ? 5 : body.length > 550 ? 4 : 3;
    const pts = keyPoints(node.text, cap);
    const who = node.role === 'user' ? 'Your message' : PLATFORM_NAMES[state.platform] || 'The reply';
    if (pts.length < 2) {
      return `${who} — “${keyLine(node.text, node.role)}”` + splitNote.replace('\n', ' ');
    }
    return `${who} — key points:\n` + pts.map((p) => `• ${p}`).join('\n') + splitNote;
  }

  /**
   * The end-of-branch paragraph: what the branch is about, where it split off,
   * and where it left off — enough to pick the thread back up.
   */
  function branchContext(state, leafId) {
    const path = T().pathToNode(state, leafId);
    if (path.length === 0) return '';
    const last = path[path.length - 1];
    const parts = [];

    const fork = forkAbove(state, leafId);
    if (fork) {
      // With siblings around, generic keywords look the same on every
      // branch — lead with what makes THIS one different.
      const ownTexts = path.slice(fork.step - 1).map((n) => n.text);
      const sibTexts = siblingsOf(state, fork.node.id).flatMap((s) => subtreeTexts(state, s.id));
      const uniq = distinctiveKeywords(ownTexts, sibTexts);
      parts.push(
        uniq.length
          ? `This is the path about ${uniq.join(', ')}.`
          : `One of a few paths that start from the same point.`
      );
    } else {
      const kw = keywords(path.map((n) => n.text));
      parts.push(kw.length ? `This conversation is about ${kw.join(', ')}.` : `Your conversation so far.`);
    }

    parts.push(
      last.role === 'assistant'
        ? `It ends with the reply: “${keyLine(last.text, 'assistant')}”`
        : `It ends with your message: “${keyLine(last.text, 'user')}” — no reply yet.`
    );
    parts.push(`${path.length} step${path.length === 1 ? '' : 's'} · ${timeAgo(last.lastSeenAt || last.createdAt)}.`);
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
    const sibs = siblingsOf(state, nodeId);
    const parts = [];
    if (sibs.length > 0) {
      const uniq = distinctiveKeywords(texts, sibs.flatMap((s) => subtreeTexts(state, s.id)));
      parts.push(
        uniq.length
          ? `The path about ${uniq.join(', ')} — starts: “${keyLine(node.text, node.role, 70)}”`
          : `Another path — starts: “${keyLine(node.text, node.role, 70)}”`
      );
    } else {
      const kw = keywords(texts);
      parts.push(`A path${kw.length ? ` about ${kw.join(', ')}` : ''} — starts: “${keyLine(node.text, node.role, 70)}”`);
    }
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

  function uniqCap(arr, cap) {
    const out = [];
    const seen = new Set();
    for (const x of arr) {
      const k = (x || '').toLowerCase().trim();
      if (!k || seen.has(k)) continue;
      seen.add(k);
      out.push(x);
      if (out.length >= cap) break;
    }
    return out;
  }

  const statementsOf = (text) =>
    (clean(text).match(/[^.!?]+[.!?]+/g) || [])
      .map((s) => s.trim())
      .filter((s) => !s.includes('?') && s.length > 20);

  /**
   * Read one branch (root → leaf) and pull out, walking top to bottom and
   * tracking which keywords are NEW at each turn:
   *  - topics:     the distinct subjects, in the order they came up
   *  - provided:   new facts/constraints the user brought up
   *  - modelAdded: new information the assistant generated
   * "New" = introduces a keyword not seen earlier on the path, so topic shifts
   * and genuinely new information surface instead of repeats.
   */
  function branchOverview(state, leafId) {
    const path = T().pathToNode(state, leafId);
    const seen = new Set();
    const topics = [];
    const provided = [];
    const modelAdded = [];
    for (const n of path) {
      const kws = keywords([n.text], 5);
      const fresh = kws.filter((w) => !seen.has(w));
      kws.forEach((w) => seen.add(w));
      if (n.role === 'user') {
        if (fresh.length) topics.push(fresh.slice(0, 2).join(', '));
        const info = statementsOf(n.text);
        if (info.length) info.forEach((s) => provided.push(trunc(s, 80)));
        else if (fresh.length) provided.push(trunc(keyLine(n.text, 'user'), 80));
      } else {
        for (const p of keyPoints(n.text, 2)) if (p) modelAdded.push(p);
      }
    }
    return {
      topics: uniqCap(topics, 6),
      provided: uniqCap(provided, 5),
      modelAdded: uniqCap(modelAdded, 6),
    };
  }

  /** The Overview panel body: three sections as a bulleted, pre-wrap string. */
  function overviewText(state, leafId) {
    const o = branchOverview(state, leafId);
    const section = (head, items, empty) =>
      [head, ...(items.length ? items.map((x) => '• ' + x) : ['• ' + empty])].join('\n');
    return [
      section('Topics discussed:', o.topics, 'one topic so far'),
      section('You provided:', o.provided, 'mostly questions — no new facts given yet'),
      section('The model added:', o.modelAdded, 'nothing yet'),
    ].join('\n\n');
  }

  BT.heuristics = {
    PLATFORM_NAMES,
    keywords,
    distinctiveKeywords,
    keyPoints,
    branchOverview,
    overviewText,
    firstSentence,
    keyLine,
    trunc,
    timeAgo,
    forkAbove,
    siblingsOf,
    branchLabel,
    nodeContext,
    branchContext,
    foldedContext,
  };
})();
