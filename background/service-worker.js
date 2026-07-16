// BranchTree background worker.
//
// Three jobs:
//  1. The toolbar button: clicking it shows/hides the overlay in the tab.
//  2. Reload-build: the map's refresh button asks the worker to reload the
//     extension from disk (picking up an updated build) and refresh the tab,
//     so the user never has to open chrome://extensions to do it.
//  3. Optional LLM summaries: when (and only when) the user has opted in and
//     pasted their own OpenAI key in the overlay settings, content scripts
//     ask this worker to write a nicer context paragraph. The key never
//     leaves chrome.storage.local except as the Authorization header of that
//     request. Disabled (the default) means no request is ever made.

chrome.action.onClicked.addListener((tab) => {
  if (!tab?.id) return;
  chrome.tabs.sendMessage(tab.id, { type: 'BT_TOGGLE_OVERLAY' }).catch(() => {
    // No content script in this tab (not a chat site) — nothing to toggle.
  });
});

// ---------------------------------------------------------------------------
// Reload the build (the map's refresh button)
//
// chrome.runtime.reload() re-reads the unpacked extension from disk — exactly
// what the reload button on chrome://extensions does. It also invalidates the
// current tab's content script, so we remember the tab, reload the extension,
// and refresh that tab on the next startup to bring a fresh overlay back.
// ---------------------------------------------------------------------------

// Remember the tab, then reload the extension immediately. No setTimeout: an
// MV3 service worker can be terminated between a response and a timer, so the
// reload has to happen synchronously after the (fast) storage write.
//
// `bt:skipReload` is a test-only seam: chrome.runtime.reload() severs the
// devtools/CDP connection, so the e2e harness can't survive calling it. With
// the flag set, the test exercises the whole click→flag chain and then drives
// the tab refresh itself (chrome.tabs.reload, which the harness handles fine).
// The flag is never set in normal use, so real reloads happen as intended.
function reloadBuild(sender, sendResponse) {
  const tabId = sender.tab?.id ?? null;
  chrome.storage.local.set({ 'bt:reloadTab': tabId }).then(async () => {
    const { 'bt:skipReload': skip } = await chrome.storage.local.get('bt:skipReload');
    try {
      sendResponse({ ok: true });
    } catch {
      /* channel already gone */
    }
    if (!skip) chrome.runtime.reload();
  });
}

// Runs on every worker startup, including right after reloadBuild().
chrome.storage.local
  .get('bt:reloadTab')
  .then((o) => {
    const tabId = o['bt:reloadTab'];
    if (tabId == null) return;
    chrome.storage.local.remove('bt:reloadTab');
    chrome.tabs.reload(tabId).catch(() => {});
  })
  .catch(() => {});

// ---------------------------------------------------------------------------
// Optional summaries via the user's own OpenAI key
// ---------------------------------------------------------------------------

const DEFAULT_ENDPOINT = 'https://api.openai.com/v1/chat/completions';
const DEFAULT_MODEL = 'gpt-4o-mini';

const MAX_TOKENS = { node: 220, branch: 110, stub: 70, overview: 420 };

// The input is a labeled bundle (ABOVE = ancestors, THIS = what to summarize,
// BELOW = descendants, PARALLEL = other options tried at the fork). Use those
// sections for context; summarize only what each prompt names.
const SYSTEM_PROMPTS = {
  node:
    'Summarize THIS MESSAGE for a non-technical reader. Use ABOVE only for context, ' +
    'and if PARALLEL paths are shown, make clear how THIS one differs. ' +
    'If the message is short, reply with ONE plain sentence (≤18 words); ' +
    'if it is long or covers several points, reply with 3–5 bullets, each on its own ' +
    'line beginning with "• ". No jargon, no preamble — only the sentence or the bullets.',
  branch:
    'Describe THIS PATH so the reader can pick the thread back up. At most 2 short ' +
    'sentences (35 words): what it is about and where it left off. If PARALLEL paths are ' +
    'listed, lead with what makes THIS path different from them. No jargon, no preamble.',
  stub:
    'Describe THIS FOLDED PATH in ONE plain sentence (≤16 words). If PARALLEL paths are ' +
    'listed, say what makes this one different. No jargon, no preamble.',
  overview:
    'Analyze THIS conversation branch for a non-technical reader. Reply with exactly three ' +
    'sections, each a heading line followed by short "• " bullets:\n' +
    'Topics discussed:\nYou provided:\nThe model added:\n' +
    'Under "Topics discussed" list the distinct subjects, in order. Under "You provided" list ' +
    'new facts, constraints or preferences the USER gave (not their questions). Under ' +
    '"The model added" list new information the ASSISTANT generated. Keep bullets short; ' +
    'skip a bullet if there is nothing new. No preamble, nothing but the three sections.',
};

async function summarize(msg) {
  const config = (await chrome.storage.local.get('bt:llm'))['bt:llm'];
  if (!config?.enabled || !config.apiKey) return { ok: false, disabled: true };
  if (!msg.input) return { ok: false, error: 'empty input' };

  const res = await fetch(config.endpoint || DEFAULT_ENDPOINT, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: 'Bearer ' + config.apiKey,
    },
    body: JSON.stringify({
      model: config.model || DEFAULT_MODEL,
      temperature: 0.3,
      max_tokens: MAX_TOKENS[msg.kind] || 120,
      messages: [
        { role: 'system', content: SYSTEM_PROMPTS[msg.kind] || SYSTEM_PROMPTS.node },
        { role: 'user', content: String(msg.input).slice(0, 6000) },
      ],
    }),
    signal: AbortSignal.timeout(12000),
  }).catch((e) => {
    // Turn network/timeout failures into a readable result, not a throw.
    return { ok: false, __netError: e?.name === 'TimeoutError' ? 'timeout' : 'network' };
  });
  if (res.__netError) {
    return {
      ok: false,
      error:
        res.__netError === 'timeout'
          ? 'OpenAI took too long to respond.'
          : 'Couldn’t reach OpenAI — check your internet connection.',
    };
  }
  if (!res.ok) {
    await res.text().catch(() => '');
    let error = `OpenAI request failed (${res.status}).`;
    if (res.status === 401) error = 'OpenAI rejected the key (401). Re-check it in ⚙ Settings.';
    else if (res.status === 429) error = 'OpenAI is rate-limiting or the account is out of credit (429).';
    else if (res.status === 404) error = 'That model isn’t available for this key (404).';
    else if (res.status >= 500) error = 'OpenAI had a server error — try again shortly.';
    return { ok: false, error };
  }
  const data = await res.json();
  const text = data.choices?.[0]?.message?.content?.replace(/\s+/g, ' ').trim();
  return text ? { ok: true, text } : { ok: false, error: 'OpenAI returned an empty summary.' };
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.type === 'BT_LLM_SUMMARIZE') {
    summarize(msg)
      .then(sendResponse)
      .catch((e) => sendResponse({ ok: false, error: e.message }));
    return true; // keep the channel open for the async response
  }
  if (msg?.type === 'BT_RELOAD_BUILD') {
    reloadBuild(sender, sendResponse);
    return true; // keep the worker alive across the storage write + reload
  }
  return false;
});
