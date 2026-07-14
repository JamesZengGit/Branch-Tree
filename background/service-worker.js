// BranchTree background worker.
//
// Two jobs:
//  1. The toolbar button: clicking it shows/hides the overlay in the tab.
//  2. Optional LLM summaries: when (and only when) the user has opted in and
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
// Optional summaries via the user's own OpenAI key
// ---------------------------------------------------------------------------

const DEFAULT_ENDPOINT = 'https://api.openai.com/v1/chat/completions';
const DEFAULT_MODEL = 'gpt-4o-mini';

const SYSTEM_PROMPTS = {
  node:
    'You summarize one chat message for a non-technical reader. ' +
    'Reply with ONE plain sentence of at most 18 words. ' +
    'No jargon, no preamble, no quotes around your answer.',
  branch:
    'You describe one path of a branching chat so the reader can pick the thread back up. ' +
    'Reply with at most 2 short sentences, 35 words total: what the path is about and where it ' +
    'left off. If other sibling paths are listed, lead with what makes THIS path different from ' +
    'them. No jargon, no preamble.',
  stub:
    'You describe a folded-away side path of a branching chat. ' +
    'Reply with ONE plain sentence of at most 16 words. If sibling paths are listed, say what ' +
    'makes this one different. No jargon, no preamble.',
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
      max_tokens: 90,
      messages: [
        { role: 'system', content: SYSTEM_PROMPTS[msg.kind] || SYSTEM_PROMPTS.node },
        { role: 'user', content: String(msg.input).slice(0, 6000) },
      ],
    }),
    signal: AbortSignal.timeout(12000),
  });
  if (!res.ok) return { ok: false, error: 'API error ' + res.status };
  const data = await res.json();
  const text = data.choices?.[0]?.message?.content?.replace(/\s+/g, ' ').trim();
  return text ? { ok: true, text } : { ok: false, error: 'empty completion' };
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type !== 'BT_LLM_SUMMARIZE') return false;
  summarize(msg)
    .then(sendResponse)
    .catch((e) => sendResponse({ ok: false, error: e.message }));
  return true; // keep the channel open for the async response
});
