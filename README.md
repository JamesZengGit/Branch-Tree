# 🌳 BranchTree — a map of your conversation

BranchTree is a Chrome extension that draws a little map of your **ChatGPT**,
**Claude** or **Grok** conversation, right on the page. Every time you edit a
message or retry a reply, the chat quietly splits into another path — the site
only shows you one path at a time. BranchTree shows you all of them.

**Nothing to set up.** No account, no keys, no buttons to press first. Open a
chat and the map appears in the top right, faded out of your way until you
move your mouse over it. Everything stays in your browser — BranchTree never
sends your conversations anywhere.

## What it does

| | |
|---|---|
| 🗺 **A live map** | The conversation appears as a tree, newest steps at the bottom. It reads the chat on its own and keeps up as you talk. The path you're on is highlighted, with a “● here” marker. |
| 🖱 **Click to travel** | Click any step on the map and two things happen: the map centers on it, and the page itself flips to that path — BranchTree clicks the site's own `‹ 2/3 ›` arrows for you and scrolls to the message. It never types or sends anything. |
| 🎯 **Focus** | When lots of paths pile up, the map folds away everything except where you are (it does this by itself when things get crowded). Star ☆ a path ending to keep it in view too. “Show all” unfolds everything. |
| 📄 **Plain-words summaries** | Every step has a small ❝ button in its top-left corner that swaps the text for a short description of that step. Every path ends with a note — what it's about, where it split off, where it left off — so you can pick the thread back up days later. Written by simple text rules in your browser, not by an AI. |
| 🗂 **Cancel and stash** | Done with a path? Press ✕ and confirm — it's tucked into the **Stashed** list (the chat on the website is untouched). Bring it back anytime. If you start typing in a path you cancelled, BranchTree gently lets you know — and if you send a message there, the path comes back to the map by itself, so nothing you write is ever hidden. |
| ✨ **Nicer summaries (optional, off)** | If you have your own OpenAI key, the ⚙ settings let the summaries be written by OpenAI instead of the built-in text rules. This is entirely optional: it's **off** unless you turn it on, and while it's on, parts of the conversation are sent to OpenAI using your key (saved only in your browser). Turn it off and everything is on-device again. |

## Install (2 minutes)

1. Download / copy this folder to your computer.
2. In Chrome, open `chrome://extensions` (type it in the address bar).
3. Turn on **Developer mode** (toggle in the top-right corner).
4. Click **Load unpacked** and choose this folder (`branchtree`).
5. Open [chatgpt.com](https://chatgpt.com), [claude.ai](https://claude.ai) or
   [grok.com](https://grok.com) and chat — the map appears on its own.

The toolbar button (or the — button on the map) tucks the map into a small 🌳
bubble; click the bubble to bring it back.

## Good to know

- **BranchTree never sends messages and never types for you.** Switching paths
  is just automated clicks of the same arrows you could click yourself. And
  unless you switch on the optional OpenAI summaries yourself, it never talks
  to any server either.
- **Old paths from before you installed it** appear on the map once you flip
  through them once with the site's `‹ 2/3 ›` arrows.
- **Cancelling is map-only.** Nothing is deleted from the website — a stashed
  path is just hidden from the map until you bring it back.
- Conversation maps live in Chrome's local extension storage on your machine.
- **If a site update breaks reading** (the map stops updating), that site
  changed its page structure — the adapters in `content/adapters.js` may need
  a selector refresh.

## Project layout

```
manifest.json                 Manifest V3 definition
background/service-worker.js  Toolbar toggle + optional BYO-key summary fetch
content/tree.js               Branch-tree construction from page snapshots
content/heuristics.js         Local extractive context paragraphs (default)
content/llm.js                Optional opt-in OpenAI summaries: cache + queue
content/adapters.js           Site adapters: read chats, find branch arrows
content/navigate.js           Drives the site's own arrows to switch branches
content/overlay.js            The top-right overlay: tree, focus, stash, ⚙
content/main.js               Glue: snapshots, storage, typing warnings
test/mock-chatgpt.html        Mock ChatGPT page with working branch arrows
test/e2e.mjs                  End-to-end suite (npm run test:e2e)
test/live-smoke.mjs           Optional live OpenAI check (reads .env)
```

## Development

```
npm install
npm run test:e2e         # headless Chromium against the mock page
HEADED=1 npm run test:e2e
```

The e2e suite loads the real extension into Chromium against
`test/mock-chatgpt.html`, which simulates ChatGPT's tricky behaviors:
streaming replies, "Thinking" placeholders, thought-process blocks, edit boxes
that replace turns mid-edit, progressive re-renders, and real `‹ n/m ›`
branch arrows. The optional-summaries plumbing is tested against a local mock
OpenAI server — no key needed, and the suite asserts zero requests are made in
the default (off) configuration.

**.env** (developers only): copy `.env.example` to `.env` and add your
`OPENAI_API_KEY` to run `npm run test:live`, a one-request live check of the
summary path against the real API. `.env` is gitignored and the extension
itself never reads it — end users paste their key into the ⚙ settings instead.

**Live site smoke** (`npm run test:site`, best with `HEADED=1`): loads the
extension against the real chatgpt.com, sends one short message, and verifies
the adapters on the production DOM. The browser profile persists in
`test/.tmp/live-profile`, so you can log in once (headed) to unlock the
deepest check — a real edit → branch → arrow-driven switch — or test
`SITE=claude` / `SITE=grok`.
