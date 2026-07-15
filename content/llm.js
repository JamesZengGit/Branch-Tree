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

  const clip = (t, n) => H().trunc(t || '', n);

  function buildInput(kind, state, nodeId) {
    const node = state.nodes[nodeId];
    if (!node) return '';
    if (kind === 'node') {
      return (
        (node.role === 'user' ? 'Message written by the user:\n' : 'Assistant reply:\n') +
        clip(node.text, 1200)
      );
    }
    if (kind === 'branch') {
      const path = T().pathToNode(state, nodeId).slice(-8);
      const fork = H().forkAbove(state, nodeId);
      const lines = path.map(
        (n) => (n.role === 'user' ? 'User: ' : 'Assistant: ') + clip(n.text, 300)
      );
      if (fork) {
        lines.unshift(
          `(This path split off at step ${fork.step}, option ${fork.option} of ${fork.of}.)`
        );
        const sibs = H().siblingsOf(state, fork.node.id);
        if (sibs.length) {
          lines.push(
            `(Sibling paths at that fork start with: ${sibs
              .map((s) => `“${clip(s.text, 70)}”`)
              .join(' / ')} — focus on what makes THIS path different.)`
          );
        }
      }
      return lines.join('\n');
    }
    // 'stub' — describe the folded subtree, contrasted with its siblings
    const ids = [nodeId, ...T().descendantIds(state, nodeId)].slice(0, 10);
    const lines = ids.map((id) => {
      const n = state.nodes[id];
      return (n.role === 'user' ? 'User: ' : 'Assistant: ') + clip(n.text, 200);
    });
    const sibs = H().siblingsOf(state, nodeId);
    if (sibs.length) {
      lines.push(
        `(Sibling paths start with: ${sibs.map((s) => `“${clip(s.text, 60)}”`).join(' / ')}.)`
      );
    }
    return lines.join('\n');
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
