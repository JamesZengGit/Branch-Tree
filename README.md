# 🌿 Branchboard — Chat Branch Manager

A Chrome extension that gives you a live map of your **ChatGPT**, **Claude** and **Grok**
conversations — every branch you've created by editing a prompt or regenerating a reply —
and lets you compare, fact-check, and move messages between models.

No account, no server, no API keys. Everything stays in your browser.

## What it does

| Feature | What you get |
|---|---|
| 🌳 **Branch tree** | Edits and regenerations on the chat sites appear as branches in a visual tree. The branch currently shown on the page is highlighted. |
| 🧭 **Context reminders** | Click any message to see where you are: which branch, where it split off, what the branch is about, and how deep you are. |
| 📍 **Find on page** | Jump from the tree to the actual message on the website — it scrolls into view and flashes. |
| ✏️ **Insert prompts** | Draft a prompt in the panel and place it into the site's chat box. You always press send yourself. |
| ⚖ **Compare replies** | Pick any two messages — sibling branches, or answers from *different models* — and see a side-by-side view with word-level differences highlighted. |
| ⚠ **Fact-check flags** | Statements that deserve a double-check (statistics, dates, cited studies, superlatives, absolute claims) are flagged automatically. One click opens a web search; you confirm ✓ or dispute ✗. |
| ⇄ **Migrate across models** | Send a message — with its branch context automatically compiled — from ChatGPT to Claude, Claude to Grok, or any other direction. It lands in the other model's chat box ready to send. |

## Install (2 minutes)

1. Download / copy this folder to your computer.
2. In Chrome, open `chrome://extensions` (type it in the address bar).
3. Turn on **Developer mode** (toggle in the top-right corner).
4. Click **Load unpacked** and choose this folder (`branchtree`).
5. Pin 🌿 Branchboard from the puzzle-piece menu, then click it to open the side panel.

Requires Chrome 114 or newer.

## How to use it

1. Open [chatgpt.com](https://chatgpt.com), [claude.ai](https://claude.ai) or [grok.com](https://grok.com) and chat normally.
2. Click the Branchboard icon — the side panel shows your conversation as a tree.
3. **Make a branch**: on the chat site, edit one of your earlier prompts or hit
   "regenerate" on a reply. A `⑂` fork appears in the tree.
4. **Click a message** in the tree to open the detail drawer: full text, context
   reminder, fact-check flags, and the action buttons (Find on page / Compare /
   Send to another model / Copy).
5. **Compare**: click ⚖ on one message, then ⚖ on another, then **Compare**.
6. **Migrate**: with another model's tab open, click **⇄ Send to another model**,
   review the compiled context, and place it in the other tab's chat box.

## Good to know

- **Branchboard never sends messages for you.** Inserting and migrating only fill
  the chat box; you review and press send.
- **Fact-check flags are heuristics.** They mark statements that are *worth
  verifying* — they don't know what's true. The "Check on the web" button opens a
  search so you can decide.
- **Branches it can't see:** Branchboard learns branches as you view them. Old
  branches from before it was installed appear once you flip through them with
  the sites' `< 2/2 >` arrows.
- **Privacy:** conversation maps are stored in Chrome's local extension storage
  on your machine only. Deleting a conversation in Branchboard (🗑) doesn't touch
  the chat on the website.
- **If a site update breaks reading** (the tree stops updating), that site
  changed its page structure — the adapters in `content/content.js` may need a
  selector refresh.

## Project layout

```
manifest.json                 Manifest V3 definition
background/service-worker.js  Message hub: sync, storage, routing
content/content.js            Site adapters: read chats, locate, insert
sidepanel/                    The panel UI (tree, compare, claims, migrate)
lib/tree.js                   Branch-tree construction from page snapshots
lib/factcheck.js              Heuristic claim detection
lib/diff.js                   Word-level diff for the compare view
lib/migrate.js                Cross-model context compilation
```
