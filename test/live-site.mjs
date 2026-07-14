// LIVE-SITE smoke test: loads the real extension into Chromium against the
// real chatgpt.com (which allows logged-out chatting) and validates the
// adapters against today's production DOM — the one thing the mock can't do.
//
//   npm run test:site              headless
//   HEADED=1 npm run test:site     watch it (WSLg) — also lets you log in
//
// The browser profile persists in test/.tmp/live-profile. For the deepest
// checks (editing a message → real branch arrows), ChatGPT may require a
// logged-in session: run once with HEADED=1, log in yourself, and run again.
// claude.ai and grok.com require login outright, so they're only reachable
// that way too (set SITE=claude or SITE=grok after logging in).
//
// The script sends at most ONE short cooking question to the site, exactly
// as a user would. It classifies what it reaches (bot wall / login wall /
// usable chat) and runs every check that's reachable, reporting the rest as
// SKIPPED rather than failed.

import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TMP = path.join(ROOT, 'test', '.tmp');
const ART = path.join(ROOT, 'test', 'artifacts');
const CHROMIUM = process.env.CHROMIUM_PATH || '/snap/bin/chromium';
const SITE = process.env.SITE || 'chatgpt';
const URLS = {
  chatgpt: 'https://chatgpt.com/',
  claude: 'https://claude.ai/new',
  grok: 'https://grok.com/',
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let hardFailures = 0;
const pass = (m) => console.log(`  ✔ ${m}`);
const fail = (m, d = '') => {
  hardFailures++;
  console.error(`  ✘ ${m}${d ? ' — ' + d : ''}`);
};
const skip = (m, why) => console.log(`  ▷ SKIPPED: ${m} (${why})`);

async function main() {
  mkdirSync(ART, { recursive: true });
  console.log(`Launching Chromium (persistent profile) against ${URLS[SITE]} …`);
  const browser = await puppeteer.launch({
    executablePath: CHROMIUM,
    headless: process.env.HEADED ? false : true,
    userDataDir: path.join(TMP, 'live-profile'),
    args: [
      `--disable-extensions-except=${ROOT}`,
      `--load-extension=${ROOT}`,
      '--no-first-run',
      '--disable-gpu',
      '--window-size=1400,950',
    ],
    defaultViewport: { width: 1400, height: 950 },
  });

  try {
    const swTarget = await browser.waitForTarget(
      (t) => t.type() === 'service_worker' && t.url().includes('service-worker.js'),
      { timeout: 20000 }
    );
    const sw = await swTarget.worker();
    pass('extension loaded into a real browser session');

    const page = await browser.newPage();
    await page.goto(URLS[SITE], { waitUntil: 'domcontentloaded', timeout: 60000 });
    await sleep(6000); // let the SPA (and any challenge) settle

    // ---- classify what we reached -----------------------------------------
    const state = await page.evaluate(() => {
      const text = document.body?.innerText || '';
      const composer = document.querySelector(
        '#prompt-textarea, [data-testid="chat-input"], form div[contenteditable="true"], form textarea'
      );
      return {
        challenge:
          /verify you are human|checking your browser|just a moment/i.test(text + ' ' + document.title) ||
          !!document.querySelector('iframe[src*="challenge"], iframe[title*="challenge" i]'),
        loginWall: !composer && /log in|sign in|sign up/i.test(text),
        composer: !!composer,
        title: document.title,
      };
    });
    await page.screenshot({ path: path.join(ART, `live-${SITE}-landing.png`) });
    console.log(`  📸 landing → test/artifacts/live-${SITE}-landing.png`);

    if (state.challenge) {
      skip('everything beyond load', 'bot-check challenge page — run with HEADED=1 and pass it once; the profile persists');
      return;
    }
    if (!state.composer) {
      skip('everything beyond load', `no composer — likely a login wall (“${state.title}”). Run HEADED=1, log in once, re-run`);
      return;
    }
    pass(`reached a usable ${SITE} chat page (composer found by the adapter's selectors)`);

    // ---- overlay auto-appears on the real site ------------------------------
    const overlay = await page.evaluate(() => {
      const root = document.getElementById('branchtree-host')?.shadowRoot;
      const panel = root?.querySelector('.panel');
      if (!panel) return null;
      const r = panel.getBoundingClientRect();
      return {
        topRight: window.innerWidth - r.right < 40 && r.top < 40,
        opacity: parseFloat(getComputedStyle(panel).opacity),
      };
    });
    if (!overlay) fail('overlay injected on the live page');
    else {
      pass('overlay auto-appeared, no setup');
      if (overlay.topRight && overlay.opacity <= 0.35) pass('top-right and almost transparent at rest');
      else fail('overlay placement/opacity', JSON.stringify(overlay));
    }

    // ---- send ONE real message and watch the capture ------------------------
    console.log('  … sending one short message (as a user would) and waiting for the reply');
    const focused = await page.evaluate(() => {
      const cands = document.querySelectorAll(
        '#prompt-textarea, [data-testid="chat-input"], form div[contenteditable="true"], form textarea'
      );
      for (const el of cands) {
        const r = el.getBoundingClientRect();
        if (r.width > 0 && r.height > 0) {
          el.scrollIntoView({ block: 'center' });
          el.focus();
          el.click();
          return true;
        }
      }
      return false;
    });
    if (!focused) {
      fail('composer is focusable');
      return;
    }
    await page.keyboard.type('In one sentence, what is the trick to good pasta carbonara?', { delay: 25 });
    await page.keyboard.press('Enter');

    const getConv = async () => {
      const all = await sw.evaluate(() => chrome.storage.local.get(null));
      const key = Object.keys(all)
        .filter((k) => k.startsWith(`bt:conv:${SITE}:`))
        .sort((a, b) => (all[b].nodes ? Object.keys(all[b].nodes).length : 0) - (all[a].nodes ? Object.keys(all[a].nodes).length : 0))[0];
      return key ? all[key] : null;
    };
    let conv = null;
    const deadline = Date.now() + 120000;
    while (Date.now() < deadline) {
      conv = await getConv();
      if (conv && Object.keys(conv.nodes).length >= 2) break;
      await sleep(1500);
    }
    if (!conv || Object.keys(conv.nodes).length < 2) {
      fail('captured the live exchange (user + reply nodes)', `nodes: ${conv ? Object.keys(conv.nodes).length : 'no conv'}`);
      await page.screenshot({ path: path.join(ART, `live-${SITE}-after-send.png`) });
      return;
    }
    const nodes = Object.values(conv.nodes);
    pass(`captured the live exchange (${nodes.length} nodes)`);
    const reply = nodes.find((n) => n.role === 'assistant');
    if (reply && reply.text.length > 20 && !/^thinking/i.test(reply.text.trim())) {
      pass(`assistant reply captured cleanly (“${reply.text.slice(0, 60).replace(/\s+/g, ' ')}…”)`);
    } else fail('assistant reply text looks wrong', JSON.stringify(reply?.text?.slice(0, 80)));

    // ---- overlay rendered it; click-to-locate works -------------------------
    await sleep(2500);
    const cards = await page.evaluate(
      () => document.getElementById('branchtree-host').shadowRoot.querySelectorAll('.card').length
    );
    if (cards >= 2) pass(`overlay tree shows the live conversation (${cards} cards)`);
    else fail('overlay tree rendered', `cards: ${cards}`);

    await page.evaluate(() => {
      const root = document.getElementById('branchtree-host').shadowRoot;
      [...root.querySelectorAll('.card')].pop().click();
    });
    await sleep(2500);
    const flashed = await page.evaluate(() => !!document.querySelector('.branchtree-highlight'));
    if (flashed) pass('node click located + flashed the real message on the page');
    else fail('node click → locate/flash on the live DOM');
    await page.screenshot({ path: path.join(ART, `live-${SITE}-overlay.png`) });
    console.log(`  📸 overlay → test/artifacts/live-${SITE}-overlay.png`);

    // ---- deepest check: edit → real branch arrows → drive them --------------
    console.log('  … probing for the site’s edit affordance (needed for a real branch)');
    const editable = await page.evaluate(async () => {
      const user = document.querySelector('[data-message-author-role="user"], [data-testid="user-message"]');
      if (!user) return { found: false, why: 'no user turn element' };
      user.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 800));
      const scope = user.closest('article') || user.parentElement?.parentElement || document;
      const btn = [...scope.querySelectorAll('button')].find((b) =>
        /edit/i.test((b.getAttribute('aria-label') || '') + ' ' + (b.textContent || ''))
      );
      return { found: !!btn };
    });
    if (!editable.found) {
      skip('edit → branch → arrow-driving on the live site',
        'no edit button reachable (logged-out ChatGPT often hides it) — log in via HEADED=1 and re-run for this step');
    } else {
      pass('edit affordance found — a real branch can be created');
      console.log('  … creating a real branch (edit + resend), then driving the arrows');
      await page.evaluate(async () => {
        const user = document.querySelector('[data-message-author-role="user"], [data-testid="user-message"]');
        user.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
        await new Promise((r) => setTimeout(r, 500));
        const scope = user.closest('article') || document;
        [...scope.querySelectorAll('button')]
          .find((b) => /edit/i.test((b.getAttribute('aria-label') || '') + ' ' + (b.textContent || '')))
          .click();
      });
      await sleep(1500);
      await page.keyboard.down('Control');
      await page.keyboard.press('a');
      await page.keyboard.up('Control');
      await page.keyboard.type('In one sentence, what is the trick to good cacio e pepe?', { delay: 20 });
      // ChatGPT's edit box sends with the "Send" button:
      const sent = await page.evaluate(() => {
        const btn = [...document.querySelectorAll('button')].find((b) =>
          /^send$/i.test((b.textContent || '').trim()) || /send/i.test(b.getAttribute('aria-label') || '')
        );
        if (btn) btn.click();
        return !!btn;
      });
      if (!sent) await page.keyboard.press('Enter');

      let branched = null;
      const bDeadline = Date.now() + 120000;
      while (Date.now() < bDeadline) {
        branched = await getConv();
        const kids = branched
          ? Object.values(branched.nodes).filter((n) => n.parentId && branched.nodes[n.parentId] === undefined)
          : [];
        const byParent = {};
        for (const n of Object.values(branched?.nodes || {})) byParent[n.parentId] = (byParent[n.parentId] || 0) + 1;
        if (Object.values(byParent).some((c) => c > 1) && Object.keys(branched.nodes).length >= 4) break;
        await sleep(1500);
      }
      const byParent = {};
      for (const n of Object.values(branched?.nodes || {})) byParent[n.parentId] = (byParent[n.parentId] || 0) + 1;
      if (Object.values(byParent).some((c) => c > 1)) {
        pass('real edit produced a sibling branch in the tree');
        const arrows = await page.evaluate(() => {
          const user = document.querySelector('[data-message-author-role="user"], [data-testid="user-message"]');
          const scope = user?.closest('article') || document;
          return [...scope.querySelectorAll('span, div')].some(
            (e) => e.children.length === 0 && /^\s*\d+\s*\/\s*\d+\s*$/.test(e.textContent || '')
          );
        });
        if (arrows) pass('site shows an n/m counter where the adapter looks for it');
        else fail('branch arrows located on the live DOM (getBranchControls will miss them)');

        // Click the ORIGINAL leaf in the overlay → page must switch back.
        await page.evaluate(() => {
          const root = document.getElementById('branchtree-host').shadowRoot;
          const card = [...root.querySelectorAll('.card')].find((c) => c.textContent.includes('carbonara'));
          card?.click();
        });
        const sDeadline = Date.now() + 45000;
        let switched = false;
        while (Date.now() < sDeadline && !switched) {
          switched = await page.evaluate(() => (document.body.innerText || '').includes('carbonara'));
          await sleep(1500);
        }
        if (switched) pass('clicking the map drove the REAL arrows back to the first branch 🎉');
        else fail('arrow-driven branch switch on the live site');
        await page.screenshot({ path: path.join(ART, `live-${SITE}-branched.png`) });
        console.log(`  📸 branched → test/artifacts/live-${SITE}-branched.png`);
      } else {
        skip('branch verification', 'edit did not produce a second branch within 2 min (site may have blocked or queued it)');
      }
    }
  } finally {
    await browser.close();
  }
}

main()
  .then(() => {
    console.log(
      hardFailures === 0
        ? '\nLIVE-SITE SMOKE: no failures in the reachable checks'
        : `\nLIVE-SITE SMOKE: ${hardFailures} FAILURE(S)`
    );
    process.exit(hardFailures === 0 ? 0 : 1);
  })
  .catch((e) => {
    console.error('Live-site run failed:', e);
    process.exit(1);
  });
