// Optional LLM summaries (OFF by default). When the user opts in via the
// overlay's settings and pastes their own OpenAI key, the heuristic context
// paragraphs (node / end-of-branch / folded stub) are upgraded with
// model-written ones. Everything degrades gracefully: the heuristic text is
// always rendered first and simply stays if this module is disabled, has no
// key, hits an error, or is slow.
//
// Privacy: nothing here runs unless the user enabled it. Requests go through
// the background worker; results are cached on the conversation state so the
// same paragraph is never paid for twice.

(() => {
  'use strict';
  const BT = (globalThis.BranchTree = globalThis.BranchTree || {});
  const T = () => BT.tree;
  const H = () => BT.heuristics;

  const CACHE_CAP = 300;
  const MAX_INFLIGHT = 2;

  let config = null; // {enabled, apiKey, model?, endpoint?}
  let hooks = { getState: () => null, persist: () => {}, onError: () => {} };
  const pending = new Map(); // hash -> [callback]
  const failed = new Set(); // hashes that errored this session — don't retry
  const shownErrors = new Set(); // distinct error messages already surfaced
  let inflight = 0;
  const queue = [];

  function hash(str) {
    let h = 5381;
    for (let i = 0; i < str.length; i++) h = ((h << 5) + h + str.charCodeAt(i)) >>> 0;
    return h.toString(36);
  }

  async function init(h) {
    hooks = h || hooks;
    try {
      config = (await chrome.storage.local.get('bt:llm'))['bt:llm'] || null;
    } catch {
      config = null;
    }
  }

  /** Called when the settings change: adopt them and forget failures. */
  function reset(newConfig) {
    config = newConfig || null;
    failed.clear();
    shownErrors.clear();
    pending.clear();
    queue.length = 0;
  }

  const getConfig = () => config;
  const enabled = () => !!(config?.enabled && config?.apiKey);

  // -------------------------------------------------------------------------
  // Input builders — the raw material each summary kind sends to the model
  // -------------------------------------------------------------------------

  // ---------------------------------------------------------------------------
  // Prompt harness
  //
  // Every summary needs to know a node's position in the tree, not just its
  // own text. The harness assembles a labeled context bundle from three
  // directions and hands it to the model with consistent section names:
  //   ABOVE     — the ancestors (how we got here / previous context)
  //   THIS      — the node (or folded subtree) being summarized
  //   BELOW     — the descendants (where this line goes next)
  //   PARALLEL  — the sibling branches (the other options tried at this fork),
  //               each with a gist of its OWN subtree, so "what's different"
  //               is grounded, not guessed from an opening line.
  // ---------------------------------------------------------------------------

  const clip = (t, n) => H().trunc(t || '', n);
  const line = (n, len) => (n.role === 'user' ? 'User: ' : 'Assistant: ') + clip(n.text, len);

  /** Short "(covers: a, b, c)" gist of a node's own subtree. */
  function subtreeGist(state, id) {
    const texts = [state.nodes[id]?.text, ...T().descendantIds(state, id).map((d) => state.nodes[d].text)];
    const kw = H().keywords(texts, 3);
    return kw.length ? ` (covers: ${kw.join(', ')})` : '';
  }

  function aboveBlock(state, nodeId, maxTurns, clipLen) {
    const anc = T().pathToNode(state, nodeId).slice(0, -1).slice(-maxTurns);
    if (!anc.length) return '';
    return 'ABOVE (how we got here):\n' + anc.map((n) => line(n, clipLen)).join('\n');
  }

  function belowBlock(state, nodeId, clipLen, cap) {
    const ids = T().descendantIds(state, nodeId).slice(0, cap);
    if (!ids.length) return '';
    return 'BELOW (what follows on this path):\n' + ids.map((i) => line(state.nodes[i], clipLen)).join('\n');
  }

  function parallelBlock(state, forkNodeId) {
    const sibs = H().siblingsOf(state, forkNodeId);
    if (!sibs.length) return '';
    const lines = sibs.map((s, i) => `- Option ${i + 1}: “${clip(s.text, 90)}”${subtreeGist(state, s.id)}`);
    return 'PARALLEL PATHS (other options tried at this point):\n' + lines.join('\n');
  }

  function buildInput(kind, state, nodeId) {
    const node = state.nodes[nodeId];
    if (!node) return '';
    const blocks = [];

    if (kind === 'node') {
      blocks.push(aboveBlock(state, nodeId, 6, 200));
      blocks.push('THIS MESSAGE (summarize this one):\n' + line(node, 1200));
      blocks.push(belowBlock(state, nodeId, 120, 4));
      blocks.push(parallelBlock(state, nodeId)); // this node's own siblings
    } else if (kind === 'branch') {
      const path = T().pathToNode(state, nodeId).slice(-8);
      blocks.push('THIS PATH (root to where it ends):\n' + path.map((n) => line(n, 300)).join('\n'));
      const fork = H().forkAbove(state, nodeId);
      if (fork) blocks.push(parallelBlock(state, fork.node.id));
    } else if (kind === 'stub') {
      blocks.push(aboveBlock(state, nodeId, 4, 150));
      const ids = [nodeId, ...T().descendantIds(state, nodeId)].slice(0, 10);
      blocks.push('THIS FOLDED PATH:\n' + ids.map((i) => line(state.nodes[i], 200)).join('\n'));
      blocks.push(parallelBlock(state, nodeId));
    } else if (kind === 'overview') {
      const path = T().pathToNode(state, nodeId).slice(-14);
      blocks.push('CONVERSATION BRANCH (root to where it ends):\n' + path.map((n) => line(n, 400)).join('\n'));
      const fork = H().forkAbove(state, nodeId);
      if (fork) blocks.push(parallelBlock(state, fork.node.id));
    }
    return blocks.filter(Boolean).join('\n\n');
  }

  // -------------------------------------------------------------------------
  // Cache on the conversation state (persisted with it)
  // -------------------------------------------------------------------------

  function cacheGet(state, key) {
    return state.llmCache?.[key]?.text || null;
  }

  function cachePut(state, key, text) {
    state.llmCache = state.llmCache || {};
    state.llmCache[key] = { text, t: Date.now() };
    const keys = Object.keys(state.llmCache);
    if (keys.length > CACHE_CAP) {
      keys
        .sort((a, b) => state.llmCache[a].t - state.llmCache[b].t)
        .slice(0, keys.length - CACHE_CAP)
        .forEach((k) => delete state.llmCache[k]);
    }
    hooks.persist();
  }

  // -------------------------------------------------------------------------
  // Fetch queue (through the background worker; bounded concurrency)
  // -------------------------------------------------------------------------

  function pump() {
    while (inflight < MAX_INFLIGHT && queue.length > 0) {
      const job = queue.shift();
      inflight++;
      chrome.runtime
        .sendMessage({ type: 'BT_LLM_SUMMARIZE', kind: job.kind, input: job.input })
        .then((res) => {
          const cbs = pending.get(job.hash) || [];
          pending.delete(job.hash);
          if (res?.ok && res.text) {
            const state = hooks.getState();
            if (state) cachePut(state, job.hash, res.text);
            for (const cb of cbs) cb(res.text);
          } else if (!res?.disabled) {
            failed.add(job.hash); // API hiccup — keep the heuristic text
            if (res?.error && !shownErrors.has(res.error)) {
              shownErrors.add(res.error);
              hooks.onError?.(res.error); // tell the user why it didn't work
            }
          }
        })
        .catch(() => {
          pending.delete(job.hash);
          failed.add(job.hash);
        })
        .finally(() => {
          inflight--;
          pump();
        });
    }
  }

  /**
   * Upgrade one paragraph. Returns the cached text synchronously when
   * available; otherwise queues a request and calls `onText` later (maybe
   * never — the heuristic paragraph then simply remains).
   */
  function paragraph(kind, state, nodeId, onText) {
    if (!enabled() || !state?.nodes[nodeId]) return null;
    const input = buildInput(kind, state, nodeId);
    if (!input) return null;
    const key = hash(kind + '|' + input);
    const cached = cacheGet(state, key);
    if (cached) return cached;
    if (failed.has(key)) return null;
    if (pending.has(key)) {
      pending.get(key).push(onText);
      return null;
    }
    pending.set(key, [onText]);
    queue.push({ hash: key, kind, input });
    pump();
    return null;
  }

  /**
   * Force one fresh summary request and report the outcome, so turning AI on
   * always gives the user a definite answer (a working summary, or the exact
   * error) instead of silence. Result is cached on success.
   */
  function probe(state, nodeId, kind, cb) {
    if (!enabled()) return cb?.(false, 'Turn on AI summaries and add a key first.');
    const input = state?.nodes[nodeId] ? buildInput(kind, state, nodeId) : '';
    if (!input) return cb?.(false, 'Nothing to summarize yet — chat a little first.');
    chrome.runtime
      .sendMessage({ type: 'BT_LLM_SUMMARIZE', kind, input })
      .then((res) => {
        if (res?.ok && res.text) {
          const state2 = hooks.getState();
          if (state2) cachePut(state2, hash(kind + '|' + input), res.text);
          cb?.(true);
        } else {
          cb?.(false, res?.error || 'OpenAI didn’t return a summary.');
        }
      })
      .catch(() => cb?.(false, 'Couldn’t reach OpenAI — check your connection.'));
  }

  BT.llm = { init, reset, getConfig, enabled, paragraph, probe, buildInput };
})();
