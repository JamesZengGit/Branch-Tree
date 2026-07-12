// Background service worker: receives message snapshots from content scripts
// on ChatGPT / Claude / Grok tabs, merges them into per-conversation branch
// trees, runs heuristic fact-check extraction, persists everything to
// chrome.storage.local, and routes actions (locate / insert / migrate)
// between the side panel and the model tabs.

import { refreshClaims } from '../lib/factcheck.js';
import { buildMigrationText } from '../lib/migrate.js';
import { integrateSnapshot, pruneArtifacts, violatesAlternation } from '../lib/tree.js';

chrome.runtime.onInstalled.addListener(() => {
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
});

// ---------------------------------------------------------------------------
// Storage helpers
// ---------------------------------------------------------------------------

async function storageGet(key, fallback) {
  const obj = await chrome.storage.local.get(key);
  return obj[key] ?? fallback;
}

async function storageSet(entries) {
  await chrome.storage.local.set(entries);
}

const convKeyOf = (convId) => `conv:${convId}`;

async function getIndex() {
  return storageGet('convIndex', {});
}

async function getTabMap() {
  return storageGet('tabMap', {});
}

function hash(str) {
  let h = 5381;
  for (let i = 0; i < str.length; i++) h = ((h << 5) + h + str.charCodeAt(i)) >>> 0;
  return h.toString(36);
}

async function handleSnapshot(msg, sender) {
  const tabId = sender.tab?.id;
  if (!tabId || !Array.isArray(msg.messages) || msg.messages.length === 0) return { ok: false };

  // A snapshot that breaks the platform's turn structure was captured while
  // the page was in a transient state (open edit box, mid re-render) — drop
  // it; a clean snapshot follows once the page settles.
  if (violatesAlternation(msg.platform, msg.messages)) {
    return { ok: false, skipped: 'unstable-structure' };
  }

  const convId = `${msg.platform}:${hash(msg.convKey)}`;
  const state = await storageGet(convKeyOf(convId), {
    id: convId,
    platform: msg.platform,
    nodes: {},
    activePath: [],
  });

  // Heal artifacts from earlier mid-transition snapshots before integrating.
  pruneArtifacts(state, msg.platform);
  const dirty = integrateSnapshot(state, msg.messages);
  for (const id of dirty) {
    const node = state.nodes[id];
    if (node.role === 'assistant') refreshClaims(node);
  }

  const index = await getIndex();
  index[convId] = {
    id: convId,
    platform: msg.platform,
    title: msg.title || 'Untitled conversation',
    url: msg.url,
    tabId,
    updatedAt: Date.now(),
    messageCount: Object.keys(state.nodes).length,
  };

  const tabMap = await getTabMap();
  tabMap[tabId] = convId;

  await storageSet({ [convKeyOf(convId)]: state, convIndex: index, tabMap });

  // Nudge any open side panel. No listener is fine — swallow the rejection.
  chrome.runtime.sendMessage({ type: 'STATE_UPDATED', convId }).catch(() => {});
  return { ok: true, convId };
}

// ---------------------------------------------------------------------------
// Message router
// ---------------------------------------------------------------------------

const MODEL_HOSTS = ['chatgpt.com', 'chat.openai.com', 'claude.ai', 'grok.com'];

function platformOfUrl(url) {
  try {
    const u = new URL(url);
    if (u.hostname.includes('openai') || u.hostname === 'chatgpt.com') return 'chatgpt';
    if (u.hostname === 'claude.ai') return 'claude';
    if (u.hostname === 'grok.com') return 'grok';
    if (u.hostname === 'x.com' && u.pathname.startsWith('/i/grok')) return 'grok';
  } catch {
    /* not a URL */
  }
  return null;
}

async function handle(msg, sender) {
  switch (msg.type) {
    case 'SNAPSHOT':
      return handleSnapshot(msg, sender);

    case 'GET_INDEX':
      return { index: await getIndex() };

    case 'GET_STATE':
      return { state: await storageGet(convKeyOf(msg.convId), null) };

    case 'RESOLVE_TAB': {
      const tabMap = await getTabMap();
      return { convId: tabMap[msg.tabId] || null };
    }

    case 'UPDATE_CLAIM': {
      const state = await storageGet(convKeyOf(msg.convId), null);
      const claim = state?.nodes[msg.nodeId]?.claims?.find((c) => c.key === msg.claimKey);
      if (!claim) return { ok: false };
      claim.status = msg.status; // 'verified' | 'disputed' | 'dismissed' | 'pending'
      await storageSet({ [convKeyOf(msg.convId)]: state });
      return { ok: true };
    }

    case 'DELETE_CONV': {
      const index = await getIndex();
      delete index[msg.convId];
      await storageSet({ convIndex: index });
      await chrome.storage.local.remove(convKeyOf(msg.convId));
      return { ok: true };
    }

    case 'LIST_MODEL_TABS': {
      const tabs = await chrome.tabs.query({});
      const result = [];
      for (const t of tabs) {
        const platform = platformOfUrl(t.url || '');
        if (platform) {
          result.push({ tabId: t.id, title: t.title, platform, windowId: t.windowId });
        }
      }
      return { tabs: result };
    }

    case 'LOCATE': {
      await chrome.tabs.update(msg.tabId, { active: true });
      const res = await chrome.tabs.sendMessage(msg.tabId, {
        type: 'LOCATE_MESSAGE',
        text: msg.text,
      });
      return res || { ok: false };
    }

    case 'INSERT': {
      await chrome.tabs.update(msg.tabId, { active: true });
      const res = await chrome.tabs.sendMessage(msg.tabId, {
        type: 'INSERT_PROMPT',
        text: msg.text,
      });
      return res || { ok: false };
    }

    case 'MIGRATE': {
      const state = await storageGet(convKeyOf(msg.convId), null);
      if (!state || !state.nodes[msg.nodeId]) return { ok: false, error: 'Message not found' };
      const text = buildMigrationText(state, msg.nodeId, msg.includeContext);
      await chrome.tabs.update(msg.targetTabId, { active: true });
      const res = await chrome.tabs.sendMessage(msg.targetTabId, {
        type: 'INSERT_PROMPT',
        text,
      });
      return res || { ok: false, error: 'Target tab did not respond' };
    }

    default:
      return { error: 'Unknown message type: ' + msg.type };
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  handle(msg, sender)
    .then(sendResponse)
    .catch((e) => sendResponse({ ok: false, error: e.message }));
  return true; // keep the channel open for the async response
});

// Clean up tab → conversation mappings when tabs close.
chrome.tabs.onRemoved.addListener(async (tabId) => {
  const tabMap = await getTabMap();
  if (tabMap[tabId]) {
    delete tabMap[tabId];
    await storageSet({ tabMap });
  }
});
