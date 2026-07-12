// Side panel app: renders the branch tree, the message detail drawer with
// context reminders and fact-check claims, the comparison view, and the
// cross-model migration dialog.

import { diffWords, textStats } from '../lib/diff.js';
import { buildMigrationText, pathToNode, PLATFORM_NAMES } from '../lib/migrate.js';

const send = (msg) => chrome.runtime.sendMessage(msg);
const $ = (id) => document.getElementById(id);

const state = {
  index: {}, // convId -> summary
  convId: null,
  conv: null, // full tree state
  selectedNodeId: null,
  comparePicks: [], // [{convId, nodeId, label}] max 2
};

// ---------------------------------------------------------------------------
// Small DOM helper (everything goes through textContent — no injected HTML)
// ---------------------------------------------------------------------------

function el(tag, props = {}, children = []) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') node.className = v;
    else if (k === 'text') node.textContent = v;
    else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v);
  }
  for (const c of children) node.appendChild(c);
  return node;
}

let toastTimer = null;
function toast(message) {
  const t = $('toast');
  t.textContent = message;
  t.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.add('hidden'), 3200);
}

// ---------------------------------------------------------------------------
// Data loading
// ---------------------------------------------------------------------------

async function loadIndex() {
  const res = await send({ type: 'GET_INDEX' });
  state.index = res.index || {};
}

async function loadConv(convId) {
  state.convId = convId;
  const res = convId ? await send({ type: 'GET_STATE', convId }) : { state: null };
  state.conv = res.state;
  if (state.selectedNodeId && !state.conv?.nodes[state.selectedNodeId]) {
    state.selectedNodeId = null;
  }
}

async function pickConvForActiveTab() {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab) return null;
    const res = await send({ type: 'RESOLVE_TAB', tabId: tab.id });
    return res.convId;
  } catch {
    return null;
  }
}

async function refresh({ keepConv = true } = {}) {
  await loadIndex();
  let convId = keepConv ? state.convId : null;
  if (!convId || !state.index[convId]) convId = await pickConvForActiveTab();
  if (!convId || !state.index[convId]) {
    const all = Object.values(state.index).sort((a, b) => b.updatedAt - a.updatedAt);
    convId = all[0]?.id || null;
  }
  await loadConv(convId);
  render();
}

// ---------------------------------------------------------------------------
// Tree helpers
// ---------------------------------------------------------------------------

function childrenOf(parentId) {
  return Object.values(state.conv.nodes)
    .filter((n) => n.parentId === parentId)
    .sort((a, b) => a.createdAt - b.createdAt);
}

function pendingClaims(node) {
  return (node.claims || []).filter((c) => c.status === 'pending');
}

function allPendingClaims() {
  if (!state.conv) return [];
  const out = [];
  for (const node of Object.values(state.conv.nodes)) {
    for (const claim of pendingClaims(node)) out.push({ node, claim });
  }
  return out;
}

function descendantCount(nodeId) {
  return childrenOf(nodeId).reduce((sum, c) => sum + 1 + descendantCount(c.id), 0);
}

const STOPWORDS = new Set(
  ('the a an and or but if then of to in on for with about as is are was were be been being ' +
    'this that these those it its i you he she we they them my your our their what which who ' +
    'how when where why can could should would will shall may might must do does did not no ' +
    'yes so at by from up down out over under again more most some such only own same than ' +
    'too very just also there here have has had please make let get got')
    .split(' ')
);

function keywords(texts, limit = 4) {
  const freq = {};
  for (const t of texts) {
    for (const w of (t.toLowerCase().match(/[a-z][a-z'-]{3,}/g) || [])) {
      if (!STOPWORDS.has(w)) freq[w] = (freq[w] || 0) + 1;
    }
  }
  return Object.entries(freq)
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([w]) => w);
}

/**
 * Context reminder for a node: which branch it lives on, where that branch
 * split off, and what the branch is about.
 */
function contextReminder(node) {
  const path = pathToNode(state.conv, node.id);
  const platform = PLATFORM_NAMES[state.conv.platform] || state.conv.platform;
  const parts = [];

  const firstUser = path.find((n) => n.role === 'user');
  if (firstUser) {
    parts.push(`Conversation on ${platform}, started with: “${trunc(firstUser.text, 90)}”`);
  }

  // Nearest branch point at or above this node.
  let branchPoint = null;
  for (let i = path.length - 1; i >= 0; i--) {
    const siblings = childrenOf(path[i].parentId).filter((s) => s.role === path[i].role);
    if (siblings.length > 1) {
      branchPoint = { node: path[i], step: i + 1, option: siblings.indexOf(path[i]) + 1, of: siblings.length };
      break;
    }
  }
  if (branchPoint) {
    const kind = branchPoint.node.role === 'user' ? 'an edited prompt' : 'a regenerated reply';
    parts.push(
      `This is branch option ${branchPoint.option} of ${branchPoint.of}, split at step ${branchPoint.step} by ${kind}: “${trunc(branchPoint.node.text, 80)}”`
    );
  } else {
    parts.push('This message is on the main line — no branching above it.');
  }

  const kw = keywords(path.map((n) => n.text));
  if (kw.length) parts.push(`Topics on this branch: ${kw.join(', ')}`);

  parts.push(`${path.length} message${path.length === 1 ? '' : 's'} deep · last seen ${timeAgo(node.lastSeenAt)}`);
  return parts;
}

const trunc = (t, n) => {
  const s = (t || '').replace(/\s+/g, ' ').trim();
  return s.length > n ? s.slice(0, n) + '…' : s;
};

function timeAgo(ts) {
  if (!ts) return 'unknown';
  const s = Math.floor((Date.now() - ts) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return `${Math.floor(s / 86400)} d ago`;
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

function render() {
  renderConvSelect();
  renderFactBanner();
  renderTree();
  renderDetail();
  renderCompareTray();
}

function renderConvSelect() {
  const select = $('convSelect');
  select.innerHTML = '';
  const convs = Object.values(state.index).sort((a, b) => b.updatedAt - a.updatedAt);
  if (convs.length === 0) {
    select.appendChild(el('option', { text: 'No conversations yet' }));
    select.disabled = true;
    return;
  }
  select.disabled = false;
  for (const c of convs) {
    const name = `[${PLATFORM_NAMES[c.platform] || c.platform}] ${trunc(c.title, 40)}`;
    const opt = el('option', { value: c.id, text: name });
    if (c.id === state.convId) opt.selected = true;
    select.appendChild(opt);
  }
}

function renderFactBanner() {
  const banner = $('factBanner');
  const pending = allPendingClaims();
  if (pending.length === 0) {
    banner.classList.add('hidden');
    return;
  }
  banner.classList.remove('hidden');
  $('factBannerText').textContent =
    `⚠ ${pending.length} statement${pending.length === 1 ? '' : 's'} worth double-checking`;
}

function renderTree() {
  const tree = $('tree');
  const empty = $('emptyState');
  tree.innerHTML = '';
  if (!state.conv || Object.keys(state.conv.nodes).length === 0) {
    empty.classList.remove('hidden');
    return;
  }
  empty.classList.add('hidden');
  const activeSet = new Set(state.conv.activePath || []);
  for (const root of childrenOf('root')) {
    tree.appendChild(renderSubtree(root, activeSet, childrenOf('root').length > 1));
  }
}

function renderSubtree(node, activeSet, isBranchOption, optionLabel) {
  const wrap = el('div', { class: 'tree-node' });
  if (optionLabel) wrap.appendChild(el('div', { class: 'branch-label', text: optionLabel }));
  wrap.appendChild(renderNodeCard(node, activeSet));

  const kids = childrenOf(node.id);
  if (kids.length > 0) {
    const container = el('div', {
      class: 'tree-children' + (kids.length > 1 ? ' branch-point' : ''),
    });
    kids.forEach((kid, i) => {
      const label = kids.length > 1 ? `⑂ Branch ${i + 1} of ${kids.length}` : null;
      container.appendChild(renderSubtree(kid, activeSet, kids.length > 1, label));
    });
    wrap.appendChild(container);
  }
  return wrap;
}

function renderNodeCard(node, activeSet) {
  const classes = ['node-card'];
  if (activeSet.has(node.id)) classes.push('active-path');
  if (node.id === state.selectedNodeId) classes.push('selected');
  if (state.comparePicks.some((p) => p.nodeId === node.id)) classes.push('compare-picked');

  const flags = el('div', { class: 'node-flags' });
  const nPending = pendingClaims(node).length;
  if (nPending > 0) flags.appendChild(el('span', { class: 'flag-claims', text: `⚠${nPending}` }));
  const kids = childrenOf(node.id);
  if (kids.length > 1) flags.appendChild(el('span', { class: 'flag-branch', text: `⑂${kids.length}` }));

  return el(
    'div',
    {
      class: classes.join(' '),
      onclick: () => {
        state.selectedNodeId = node.id === state.selectedNodeId ? null : node.id;
        render();
      },
    },
    [
      el('span', { class: `role-badge ${node.role}`, text: node.role === 'user' ? 'You' : 'AI' }),
      el('span', { class: 'node-preview', text: trunc(node.text, 90) }),
      flags,
    ]
  );
}

function renderDetail() {
  const detail = $('detail');
  const node = state.conv?.nodes[state.selectedNodeId];
  if (!node) {
    detail.classList.add('hidden');
    return;
  }
  detail.classList.remove('hidden');

  const badge = $('detailRole');
  badge.textContent = node.role === 'user' ? 'You' : 'AI reply';
  badge.className = `role-badge ${node.role}`;

  const reminder = $('contextReminder');
  reminder.innerHTML = '';
  reminder.appendChild(el('b', { text: '🧭 Where you are: ' }));
  for (const line of contextReminder(node)) {
    reminder.appendChild(el('div', { text: '• ' + line }));
  }

  $('detailText').textContent = node.text;

  const claimsBox = $('detailClaims');
  claimsBox.innerHTML = '';
  const claims = node.claims || [];
  if (claims.length > 0) {
    claimsBox.appendChild(
      el('div', { class: 'muted', text: `Fact-check flags in this message (${claims.length}):` })
    );
    for (const claim of claims) claimsBox.appendChild(renderClaim(node, claim));
  }
}

function renderClaim(node, claim) {
  const statusLabels = {
    verified: '✓ You confirmed this checks out',
    disputed: '✗ You marked this as wrong or unsupported',
    dismissed: 'Dismissed',
  };
  const card = el('div', { class: `claim ${claim.status}` }, [
    el('div', { class: 'claim-reason', text: `⚠ ${claim.reason}` }),
    el('div', { class: 'claim-excerpt', text: `“${claim.excerpt}”` }),
  ]);

  if (claim.status !== 'pending') {
    card.appendChild(el('div', { class: 'claim-status', text: statusLabels[claim.status] || claim.status }));
    card.appendChild(
      el('div', { class: 'claim-actions' }, [
        el('button', { class: 'ghost', text: 'Undo', onclick: () => setClaim(node, claim, 'pending') }),
      ])
    );
    return card;
  }

  card.appendChild(
    el('div', { class: 'claim-actions' }, [
      el('button', {
        text: '🔎 Check on the web',
        onclick: () =>
          chrome.tabs.create({
            url: 'https://www.google.com/search?q=' + encodeURIComponent(claim.searchQuery),
          }),
      }),
      el('button', { text: '✓ Checks out', onclick: () => setClaim(node, claim, 'verified') }),
      el('button', { text: '✗ Wrong', onclick: () => setClaim(node, claim, 'disputed') }),
      el('button', { class: 'ghost', text: 'Dismiss', onclick: () => setClaim(node, claim, 'dismissed') }),
    ])
  );
  return card;
}

async function setClaim(node, claim, status) {
  await send({
    type: 'UPDATE_CLAIM',
    convId: state.convId,
    nodeId: node.id,
    claimKey: claim.key,
    status,
  });
  claim.status = status; // optimistic local update
  render();
  // If the review overlay is open, rebuild it so the handled claim moves on.
  const overlayOpen = !$('overlay').classList.contains('hidden');
  if (overlayOpen && $('overlayTitle').textContent.startsWith('Double-check')) {
    showClaimsReview();
  }
}

function renderCompareTray() {
  const tray = $('compareTray');
  if (state.comparePicks.length === 0) {
    tray.classList.add('hidden');
    return;
  }
  tray.classList.remove('hidden');
  $('compareTrayText').textContent =
    state.comparePicks.length === 1
      ? '1 message picked — pick one more to compare (any branch, any conversation).'
      : `Comparing: ${state.comparePicks.map((p) => p.label).join('  vs  ')}`;
  $('runCompareBtn').disabled = state.comparePicks.length !== 2;
}

// ---------------------------------------------------------------------------
// Overlay (compare / claims review / migrate share one shell)
// ---------------------------------------------------------------------------

function openOverlay(title) {
  $('overlayTitle').textContent = title;
  const body = $('overlayBody');
  body.innerHTML = '';
  $('overlay').classList.remove('hidden');
  return body;
}

function closeOverlay() {
  $('overlay').classList.add('hidden');
}

// ---- Compare ----

async function getNodeText(pick) {
  if (pick.convId === state.convId) return state.conv.nodes[pick.nodeId]?.text || '';
  const res = await send({ type: 'GET_STATE', convId: pick.convId });
  return res.state?.nodes[pick.nodeId]?.text || '';
}

async function showCompare() {
  const [a, b] = state.comparePicks;
  const [textA, textB] = await Promise.all([getNodeText(a), getNodeText(b)]);
  const { ops, truncated } = diffWords(textA, textB);

  const body = openOverlay('Side-by-side comparison');
  body.appendChild(
    el('div', {
      class: 'diff-note',
      text: 'Green = only in the right message, red = only in the left message.' +
        (truncated ? ' (Long messages — comparison truncated.)' : ''),
    })
  );

  const pane = (label, text, keepOp, cls) => {
    const stats = textStats(text);
    const textDiv = el('div', { class: 'compare-text' });
    for (const op of ops) {
      if (op.op === 'same') textDiv.appendChild(document.createTextNode(op.text));
      else if (op.op === keepOp) textDiv.appendChild(el('span', { class: cls, text: op.text }));
    }
    return el('div', { class: 'compare-pane' }, [
      el('h3', { text: label }),
      el('div', {
        class: 'compare-stats',
        text: `${stats.words} words · ~${stats.readMinutes} min read · ${stats.numbers} numbers · ${stats.codeBlocks} code blocks`,
      }),
      textDiv,
    ]);
  };

  body.appendChild(
    el('div', { class: 'compare-grid' }, [
      pane(a.label, textA, 'del', 'del'),
      pane(b.label, textB, 'add', 'add'),
    ])
  );
}

// ---- Claims review ----

function showClaimsReview() {
  const body = openOverlay('Double-check these statements');
  const pending = allPendingClaims();
  if (pending.length === 0) {
    body.appendChild(el('p', { class: 'muted', text: 'Nothing pending — all clear. 🎉' }));
    return;
  }
  body.appendChild(
    el('p', {
      class: 'muted',
      text:
        'Branchboard flags statements that are often worth verifying — numbers, dates, ' +
        'cited studies, absolute claims. It does not know if they are true; you decide.',
    })
  );
  for (const { node, claim } of pending) {
    body.appendChild(el('div', { class: 'muted', text: `In AI reply: “${trunc(node.text, 70)}”` }));
    body.appendChild(renderClaim(node, claim));
  }
}

// ---- Migrate ----

async function showMigrate() {
  const node = state.conv?.nodes[state.selectedNodeId];
  if (!node) return;

  const res = await send({ type: 'LIST_MODEL_TABS' });
  const myTab = state.index[state.convId]?.tabId;
  const tabs = (res.tabs || []).filter((t) => t.tabId !== myTab);

  const body = openOverlay('Send this message to another model');
  if (tabs.length === 0) {
    body.appendChild(
      el('p', {
        text: 'No other model tabs are open. Open ChatGPT, Claude or Grok in another tab first, then try again.',
      })
    );
    return;
  }

  const tabSelect = el('select');
  for (const t of tabs) {
    tabSelect.appendChild(
      el('option', {
        value: String(t.tabId),
        text: `${PLATFORM_NAMES[t.platform] || t.platform} — ${trunc(t.title || '', 45)}`,
      })
    );
  }

  const ctxCheck = el('input', { type: 'checkbox' });
  ctxCheck.checked = true;
  const preview = el('div', { class: 'migrate-preview' });
  const updatePreview = () => {
    preview.textContent = buildMigrationText(state.conv, node.id, ctxCheck.checked);
  };
  ctxCheck.addEventListener('change', updatePreview);
  updatePreview();

  const sendBtn = el('button', {
    class: 'primary',
    text: 'Place in that model’s chat box',
    onclick: async () => {
      sendBtn.disabled = true;
      const r = await send({
        type: 'MIGRATE',
        convId: state.convId,
        nodeId: node.id,
        targetTabId: Number(tabSelect.value),
        includeContext: ctxCheck.checked,
      });
      if (r?.ok) {
        closeOverlay();
        toast('Placed in the chat box — review it there and press send.');
      } else {
        sendBtn.disabled = false;
        toast('Could not insert: ' + (r?.error || 'unknown error'));
      }
    },
  });

  body.appendChild(el('div', { class: 'migrate-row' }, [el('label', { text: 'Send to' }), tabSelect]));
  const ctxLabel = el('label', {}, [ctxCheck]);
  ctxLabel.appendChild(document.createTextNode(' Include this branch’s context (recommended)'));
  body.appendChild(el('div', { class: 'migrate-row' }, [ctxLabel]));
  body.appendChild(el('div', { class: 'migrate-row' }, [el('label', { text: 'Preview of what will be inserted' }), preview]));
  body.appendChild(
    el('p', { class: 'muted', text: 'Nothing is sent automatically — you press send on the site.' })
  );
  body.appendChild(sendBtn);
}

// ---------------------------------------------------------------------------
// Actions wiring
// ---------------------------------------------------------------------------

$('convSelect').addEventListener('change', async (e) => {
  await loadConv(e.target.value);
  state.selectedNodeId = null;
  render();
});

$('deleteConvBtn').addEventListener('click', async () => {
  if (!state.convId) return;
  if (!confirm('Forget this conversation’s map? (The chat on the website is not affected.)')) return;
  await send({ type: 'DELETE_CONV', convId: state.convId });
  state.convId = null;
  state.selectedNodeId = null;
  await refresh({ keepConv: false });
});

$('reviewClaimsBtn').addEventListener('click', showClaimsReview);
$('closeDetailBtn').addEventListener('click', () => {
  state.selectedNodeId = null;
  render();
});
$('closeOverlayBtn').addEventListener('click', closeOverlay);
$('overlay').addEventListener('click', (e) => {
  if (e.target === $('overlay')) closeOverlay();
});

$('locateBtn').addEventListener('click', async () => {
  const node = state.conv?.nodes[state.selectedNodeId];
  const tabId = state.index[state.convId]?.tabId;
  if (!node || !tabId) return toast('The conversation tab is not open anymore.');
  const r = await send({ type: 'LOCATE', tabId, text: node.text }).catch(() => null);
  if (!r?.ok) toast(r?.error || 'Could not reach that tab — is it still open?');
});

$('compareBtn').addEventListener('click', () => {
  const node = state.conv?.nodes[state.selectedNodeId];
  if (!node) return;
  if (state.comparePicks.some((p) => p.nodeId === node.id)) {
    state.comparePicks = state.comparePicks.filter((p) => p.nodeId !== node.id);
  } else {
    if (state.comparePicks.length >= 2) state.comparePicks.shift();
    state.comparePicks.push({
      convId: state.convId,
      nodeId: node.id,
      label: `${PLATFORM_NAMES[state.conv.platform] || ''} ${node.role === 'user' ? 'prompt' : 'reply'}: ${trunc(node.text, 30)}`,
    });
  }
  render();
});

$('runCompareBtn').addEventListener('click', showCompare);
$('clearCompareBtn').addEventListener('click', () => {
  state.comparePicks = [];
  render();
});

$('migrateBtn').addEventListener('click', showMigrate);

$('copyBtn').addEventListener('click', async () => {
  const node = state.conv?.nodes[state.selectedNodeId];
  if (!node) return;
  await navigator.clipboard.writeText(node.text);
  toast('Copied.');
});

$('insertBtn').addEventListener('click', async () => {
  const text = $('insertText').value.trim();
  if (!text) return;
  const tabId = state.index[state.convId]?.tabId;
  if (!tabId) return toast('Open the conversation tab first.');
  const r = await send({ type: 'INSERT', tabId, text }).catch(() => null);
  if (r?.ok) {
    $('insertText').value = '';
    toast('Placed in the chat box — press send on the site.');
  } else {
    toast(r?.error || 'Could not reach that tab — is it still open?');
  }
});

// Live updates from the background worker.
chrome.runtime.onMessage.addListener((msg) => {
  if (msg.type === 'STATE_UPDATED') {
    if (!state.convId || msg.convId === state.convId) refresh();
    else loadIndex().then(renderConvSelect);
  }
});

// Follow the user's active tab.
chrome.tabs.onActivated.addListener(async (info) => {
  const res = await send({ type: 'RESOLVE_TAB', tabId: info.tabId }).catch(() => null);
  if (res?.convId && res.convId !== state.convId) {
    await loadIndex();
    await loadConv(res.convId);
    state.selectedNodeId = null;
    render();
  }
});

refresh({ keepConv: false });
