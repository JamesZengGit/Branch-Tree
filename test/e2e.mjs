// End-to-end test: loads the real extension into the system Chromium
// (headless) against the mock ChatGPT page and verifies every behavior in the
// product vision spec — auto-read on open, the almost-transparent top-right
// top-down overlay, focus mode + node-click sibling folding, on-page branch
// switching via the mock's real `<  n/m  >` arrows, per-node prompt↔context
// toggles, end-of-branch context paragraphs, and the Cancelled/Stashed flow
// with its typing warning and auto-restore.
//
//   npm run test:e2e            headless
//   HEADED=1 npm run test:e2e   watch it run in a WSLg window
//
// Note: snap Chromium cannot read /tmp, so the patched extension build and
// the browser profile live under test/.tmp/ (gitignored).

import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TMP = path.join(ROOT, 'test', '.tmp');
const ART = path.join(ROOT, 'test', 'artifacts');
const PORT = 8917;
const LLM_PORT = 8918;
const CHROMIUM = process.env.CHROMIUM_PATH || '/snap/bin/chromium';
const CONV_KEY = 'bt:conv:chatgpt:' + encodeURIComponent('/c/mock1');

let failures = 0;
function check(name, cond, detail = '') {
  if (cond) console.log(`  ✔ ${name}`);
  else {
    failures++;
    console.error(`  ✘ ${name}${detail ? ' — ' + detail : ''}`);
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// --- build a test copy of the extension whose manifest also matches the mock host
function buildExtension() {
  const extDir = path.join(TMP, 'ext');
  rmSync(extDir, { recursive: true, force: true });
  mkdirSync(extDir, { recursive: true });
  for (const item of ['manifest.json', 'background', 'content', 'icons']) {
    cpSync(path.join(ROOT, item), path.join(extDir, item), { recursive: true });
  }
  const manifestPath = path.join(extDir, 'manifest.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  const mockMatch = `http://localhost:${PORT}/*`;
  manifest.content_scripts[0].matches.push(mockMatch);
  manifest.host_permissions.push(mockMatch);
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
  return extDir;
}

function startServer() {
  const html = readFileSync(path.join(ROOT, 'test', 'mock-chatgpt.html'));
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(html);
  });
  return new Promise((resolve) => server.listen(PORT, () => resolve(server)));
}

// Stand-in for api.openai.com: counts requests, records auth + body, answers
// with a recognisable completion. CORS headers because the extension worker
// has no host permission for localhost.
const llmStats = { count: 0, requests: [], status: 200 }; // status: flip to 401 to test error surfacing
function startLlmServer() {
  const cors = {
    'access-control-allow-origin': '*',
    'access-control-allow-methods': 'POST, OPTIONS',
    'access-control-allow-headers': 'content-type, authorization',
  };
  const server = http.createServer((req, res) => {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, cors);
      res.end();
      return;
    }
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      llmStats.count++;
      llmStats.requests.push({ auth: req.headers.authorization || '', body });
      if (llmStats.status !== 200) {
        res.writeHead(llmStats.status, { 'content-type': 'application/json', ...cors });
        res.end(JSON.stringify({ error: { message: 'mock rejected' } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json', ...cors });
      res.end(
        JSON.stringify({
          choices: [{ message: { content: `Mock AI summary #${llmStats.count} about this path.` } }],
        })
      );
    });
  });
  return new Promise((resolve) => server.listen(LLM_PORT, () => resolve(server)));
}

async function main() {
  mkdirSync(ART, { recursive: true });
  const extDir = buildExtension();
  const server = await startServer();
  const llmServer = await startLlmServer();

  rmSync(path.join(TMP, 'profile'), { recursive: true, force: true }); // always fresh
  console.log('Launching Chromium with extension…');
  const browser = await puppeteer.launch({
    executablePath: CHROMIUM,
    headless: process.env.HEADED ? false : true,
    userDataDir: path.join(TMP, 'profile'),
    args: [
      `--disable-extensions-except=${extDir}`,
      `--load-extension=${extDir}`,
      '--no-first-run',
      '--disable-gpu',
      '--window-size=1280,900',
    ],
    defaultViewport: { width: 1280, height: 900 },
  });

  try {
    const swTarget = await browser.waitForTarget(
      (t) => t.type() === 'service_worker' && t.url().includes('service-worker.js'),
      { timeout: 20000 }
    );
    const sw = await swTarget.worker();
    console.log('Extension loaded:', new URL(swTarget.url()).host);

    const getConv = async () =>
      (await sw.evaluate((k) => chrome.storage.local.get(k), CONV_KEY))[CONV_KEY] || null;
    const waitForConv = async (predicate, label, timeoutMs = 25000) => {
      const start = Date.now();
      while (Date.now() - start < timeoutMs) {
        const conv = await getConv();
        if (conv && predicate(conv)) return conv;
        await sleep(500);
      }
      throw new Error('Timed out waiting for: ' + label);
    };
    const nodesBy = (conv, fn) => Object.values(conv.nodes).filter(fn);
    const childrenOf = (conv, id) => nodesBy(conv, (n) => n.parentId === id);

    const page = await browser.newPage();
    await page.goto(`http://localhost:${PORT}/c/mock1`, { waitUntil: 'networkidle2' });
    await page.waitForFunction(() => window.sim, { timeout: 5000 });

    // Shadow-DOM helpers (the overlay uses an open shadow root).
    await page.evaluate(() => {
      window.btRoot = () => document.getElementById('branchtree-host')?.shadowRoot || null;
      window.btq = (sel) => window.btRoot()?.querySelector(sel) || null;
      window.btqa = (sel) => [...(window.btRoot()?.querySelectorAll(sel) || [])];
      window.btCard = (needle, mode) =>
        window
          .btqa('.card' + (mode ? `[data-mode="${mode}"]` : ''))
          .find((c) => c.textContent.includes(needle)) || null;
      // Open a card's ⋯ menu and click the item matching /action/i
      // (action ∈ 'summary' | 'original' | 'star' | 'disable').
      window.btMenu = (needle, action) => {
        const card = window.btCard(needle);
        if (!card) return false;
        card.querySelector('.cbtn.menu').click();
        const item = [...window.btRoot().querySelectorAll('.menu-item')].find((b) =>
          new RegExp(action, 'i').test(b.textContent)
        );
        if (!item) return false;
        item.click();
        return true;
      };
      // Fold/unfold has its own button on the card (not in the ⋯ menu).
      window.btFold = (needle) => {
        const card = window.btCard(needle);
        if (!card) return false;
        card.querySelector('.cbtn.expand').click();
        return true;
      };
      // The single Focus/Unfold-all toggle.
      window.btUnfoldAll = () => {
        const b = window.btqa('.hbtn').find((x) => /Unfold all/.test(x.textContent));
        if (b) b.click();
      };
      window.btFocus = () => {
        const b = window.btqa('.hbtn').find((x) => /🎯 Focus/.test(x.textContent));
        if (b) b.click();
      };
    });
    const waitForShadow = async (fnBody, label, timeoutMs = 20000) => {
      try {
        await page.waitForFunction(fnBody, { timeout: timeoutMs, polling: 300 });
      } catch {
        throw new Error('Timed out waiting for: ' + label);
      }
    };

    // ---- 1. Auto-read on open + the overlay itself --------------------------
    console.log('\n[1] Auto-read on open, top-right almost-transparent top-down overlay');
    await page.evaluate(() =>
      window.sim.send(
        'How do I cook pasta carbonara properly at home?',
        'Carbonara basics: guanciale, eggs, pecorino cheese. Whisk the eggs with pecorino, fry the guanciale until crisp, then toss everything together off the heat.'
      )
    );
    let conv = await waitForConv((c) => Object.keys(c.nodes).length >= 2, 'first exchange captured');
    check('captures exactly 2 nodes with no clicks or setup', Object.keys(conv.nodes).length === 2,
      `got ${Object.keys(conv.nodes).length}`);
    check('no "Thinking" placeholder node', nodesBy(conv, (n) => /^thinking$/i.test(n.text.trim())).length === 0);
    check('reply text is final (not a partial stream)',
      nodesBy(conv, (n) => n.role === 'assistant')[0]?.text.includes('off the heat'));

    await waitForShadow(() => window.btqa('.card').length >= 2, 'overlay renders cards');
    const overlayInfo = await page.evaluate(() => {
      const panel = window.btq('.panel');
      const r = panel.getBoundingClientRect();
      const cards = window.btqa('.card').map((c) => ({
        role: c.classList.contains('user') ? 'user' : 'assistant',
        top: parseFloat(c.style.top),
      }));
      return {
        opacity: parseFloat(getComputedStyle(panel).opacity),
        right: r.right,
        top: r.top,
        innerWidth: window.innerWidth,
        cards,
      };
    });
    check('overlay sits in the top-right corner',
      overlayInfo.innerWidth - overlayInfo.right < 40 && overlayInfo.top < 40,
      JSON.stringify(overlayInfo));
    check('overlay is almost transparent at rest', overlayInfo.opacity <= 0.35,
      `opacity ${overlayInfo.opacity}`);
    const userTop = overlayInfo.cards.find((c) => c.role === 'user')?.top;
    const asstTop = overlayInfo.cards.find((c) => c.role === 'assistant')?.top;
    check('tree is top-down (root above its reply)', userTop < asstTop,
      `user@${userTop} assistant@${asstTop}`);
    check('leaf carries an end-of-branch context paragraph',
      await page.evaluate(() => {
        const leaf = window.btCard('off the heat');
        return !!leaf?.querySelector('.leafctx')?.textContent.match(/ends with|conversation|path/i);
      }));
    const chromeUi = await page.evaluate(() => {
      const panel = window.btq('.panel').getBoundingClientRect();
      const collapse = window.btqa('.hbtn').find((b) => b.textContent === '—');
      const stashBtn = window.btqa('.hbtn').find((b) => /Stashed/.test(b.textContent));
      return {
        emptyHidden: getComputedStyle(window.btq('.empty')).display === 'none',
        stashBtnHidden: !stashBtn || getComputedStyle(stashBtn).display === 'none',
        collapseInside:
          collapse.getBoundingClientRect().width > 0 &&
          collapse.getBoundingClientRect().right <= panel.right + 1,
        viewportTall: window.btq('.viewport').getBoundingClientRect().height >= 300,
      };
    });
    check('empty-state text hides once the tree exists', chromeUi.emptyHidden);
    check('Stashed button hidden while nothing is stashed', chromeUi.stashBtnHidden);
    check('header fits (collapse button inside the panel)', chromeUi.collapseInside);
    check('tree area has real height', chromeUi.viewportTall);

    // ---- 2. Thought-process stripping (dev0 parity) --------------------------
    console.log('\n[2] Second exchange (thought-process block in the reply)');
    await page.evaluate(() =>
      window.sim.send(
        'Great — what wine pairs well with carbonara?',
        'A crisp white wine pairs beautifully with carbonara. Try Frascati or Verdicchio alongside it. ' +
          'The acidity balances the egg and cheese richness without fighting the pepper. ' +
          'Chill it well and pour small glasses so the pasta stays the star. ' +
          'If you prefer red, a dry Lambrusco works surprisingly well.',
        { withThinkingBlock: true }
      )
    );
    conv = await waitForConv((c) => Object.keys(c.nodes).length >= 4, 'second exchange captured');
    check('4 nodes, linear', Object.keys(conv.nodes).length === 4, `got ${Object.keys(conv.nodes).length}`);
    check('thought process stripped from capture', !JSON.stringify(conv.nodes).includes('SECRET REASONING'));

    // ---- 2b. Overview: topics + new info for the current (linear) branch ----
    console.log('\n[2b] Overview recognizes topics and new info on the current branch');
    await page.evaluate(() => window.btqa('.hbtn').find((b) => /📋/.test(b.textContent)).click());
    await waitForShadow(() => !!window.btq('[data-testid="bt-overview"]'), 'overview panel opens');
    const ov = await page.evaluate(() => window.btq('[data-testid="bt-overview"]').textContent);
    check('overview has the three sections',
      /Topics discussed/i.test(ov) && /You provided/i.test(ov) && /model added/i.test(ov), ov.slice(0, 120));
    check('overview recognizes the two different topics (carbonara & wine)',
      /carbonara/i.test(ov) && /wine/i.test(ov), ov.slice(0, 160));
    check('overview captures what the model generated',
      /guanciale|pecorino|frascati|verdicchio/i.test(ov));
    await page.evaluate(() => window.btqa('.dialog .hbtn').find((b) => b.textContent === 'Close').click());

    // ---- 3. Edit creates a sibling branch (edit box open, dev0 parity) ------
    console.log('\n[3] Edit message (edit box open 3s, then branch)');
    await page.evaluate(() =>
      window.sim.edit(1, 'Can you make carbonara vegetarian instead?',
        'Vegetarian carbonara: swap the guanciale for smoked mushrooms, keep the eggs and use a vegetarian pecorino-style cheese.'));
    conv = await waitForConv((c) => Object.keys(c.nodes).length >= 6, 'edited branch captured');
    const firstReply = nodesBy(conv, (n) => n.role === 'assistant' && n.text.includes('off the heat'))[0];
    check('6 nodes total (no phantom nodes from the edit box)', Object.keys(conv.nodes).length === 6,
      `got ${Object.keys(conv.nodes).length}`);
    check('edit created a sibling branch (2 children under the first reply)',
      childrenOf(conv, firstReply.id).length === 2, `got ${childrenOf(conv, firstReply.id).length}`);
    check('no assistant-under-assistant artifact',
      nodesBy(conv, (n) => n.role === 'assistant' && conv.nodes[n.parentId]?.role === 'assistant').length === 0);
    check('arrows are hover-mounted like the real site (absent before, present after)',
      await page.evaluate(async () => {
        const before = !!document.querySelector('.branch-nav');
        for (const t of document.querySelectorAll('article')) {
          t.dispatchEvent(new MouseEvent('pointerover', { bubbles: true }));
        }
        await new Promise((r) => setTimeout(r, 100));
        return !before && !!document.querySelector('.branch-nav .counter');
      }));

    // ---- 4. Per-node prompt↔context toggle (top-left) ------------------------
    console.log('\n[4] Per-node prompt↔context toggle');
    await waitForShadow(() => window.btqa('.card').length >= 6, 'overlay shows all 6 nodes');
    const toggleInfo = await page.evaluate(() => {
      const card = window.btCard('carbonara properly');
      const row = card.querySelector('.crow');
      const fold = card.querySelector('.cbtn.expand');
      const before = card.querySelector('.body').textContent;
      const beforeIsCtx = card.querySelector('.body').classList.contains('ctx');
      window.btMenu('carbonara properly', 'summary'); // ⋯ → Show summary
      const after = window.btCard('carbonara properly'); // the quote keeps it findable
      return {
        foldIsTopLeft: row.firstElementChild === fold,
        beforeIsCtx,
        afterIsCtx: after.querySelector('.body').classList.contains('ctx'),
        afterText: after.querySelector('.body').textContent,
        before,
      };
    });
    check('fold is its own button at the node’s top-left', toggleInfo.foldIsTopLeft);
    check('body starts as the raw prompt text', !toggleInfo.beforeIsCtx && toggleInfo.before.includes('carbonara properly'));
    check('⋯ → summary switches the body to a plain-words summary',
      toggleInfo.afterIsCtx && /You asked/.test(toggleInfo.afterText), toggleInfo.afterText);
    check('heuristic summary stays short',
      await page.evaluate(() => window.btCard('carbonara properly').querySelector('.body').textContent.length <= 150));
    await page.evaluate(() => window.btMenu('carbonara properly', 'original')); // ⋯ → Show the original text
    check('⋯ → original flips back to the raw text',
      await page.evaluate(() => !window.btCard('carbonara properly').querySelector('.body').classList.contains('ctx')));

    // ---- 4b. Foldable cards via their own button ---------------------------
    console.log('\n[4b] The fold button (not the menu) shows the whole message');
    const foldedShowsAll = await page.evaluate(
      () => window.btCard('Frascati').querySelector('.body').textContent.includes('Lambrusco'));
    await page.evaluate(() => window.btFold('Frascati')); // unfold via the card button
    const foldOpen = await page.evaluate(() => {
      const open = window.btCard('Lambrusco');
      return {
        openHasFullBody: !!open?.querySelector('.body.full'),
        wider: open ? open.getBoundingClientRect().width > 200 : false,
      };
    });
    check('folded card clips a long reply', !foldedShowsAll);
    check('unfolded card shows the entire reply text', foldOpen.openHasFullBody);
    check('unfolded card widens for reading', foldOpen.wider);
    check('folds back to the compact card',
      await page.evaluate(() => {
        window.btFold('Lambrusco'); // fold up again
        return !window.btCard('Lambrusco');
      }));

    // ---- 4c. Dense boxes summarize into key-point bullets ------------------
    console.log('\n[4c] A box with a lot of info summarizes into key-point bullets');
    const dense = await page.evaluate(() => {
      window.btMenu('Frascati', 'summary'); // ⋯ → Show summary
      const card = window.btCard('key points') || window.btCard('Frascati'); // re-query (re-rendered)
      const body = card && card.querySelector('.body.ctx');
      const text = body ? body.textContent : '';
      return { isCtx: !!body, bullets: (text.match(/•/g) || []).length, text: text.slice(0, 140) };
    });
    check('a dense box summary is a bulleted key-points list',
      dense.isCtx && dense.bullets >= 2, `bullets=${dense.bullets} · ${dense.text}`);
    await page.evaluate(() => window.btMenu('key points', 'original')); // back to raw
    check('a short box summary stays a single line (no bullets)',
      await page.evaluate(() => {
        window.btMenu('carbonara properly', 'summary');
        const text = window.btCard('carbonara properly').querySelector('.body').textContent;
        window.btMenu('carbonara properly', 'original');
        return !text.includes('•');
      }));

    // ---- 5. Click a node: centering, sibling folding, PAGE branch switch ----
    console.log('\n[5] Click a node → focus folds siblings to context stubs + page switches branch');
    // The page currently shows the vegetarian branch; click the wine leaf.
    await page.evaluate(() => window.btCard('Frascati').click());
    // The flash is applied when navigation completes and clears itself after a
    // few seconds — poll for it now rather than after the slower checks below,
    // which could otherwise outlast it.
    let flashed = false;
    const flashSeen = page
      .waitForFunction(() => !!document.querySelector('.branchtree-highlight'), {
        timeout: 20000,
        polling: 150,
      })
      .then(() => (flashed = true))
      .catch(() => {});
    await waitForShadow(
      () => window.btqa('.card[data-mode="stub"]').length >= 1,
      'sibling folds into a stub'
    );
    const foldInfo = await page.evaluate(() => {
      const stub = window.btCard('vegetarian', 'stub');
      return {
        stubCount: window.btqa('.card[data-mode="stub"]').length,
        fullCount: window.btqa('.card[data-mode="full"]').length,
        stubExists: !!stub,
        stubBodyIsContext: !!stub?.querySelector('.body.ctx'),
        stubBadge: stub?.querySelector('.hiddenbadge')?.textContent || '',
        mushroomReplyHidden: !window.btCard('smoked mushrooms', 'full'),
        clickedFocused: !!window.btCard('Frascati')?.classList.contains('focused'),
      };
    });
    check('clicked branch stays fully expanded (4 full cards)', foldInfo.fullCount === 4,
      `got ${foldInfo.fullCount}`);
    check('sibling stays visible at its level as a folded stub', foldInfo.stubExists && foldInfo.stubCount === 1,
      `stubs ${foldInfo.stubCount}`);
    check('stub body switched to the branch-context paragraph', foldInfo.stubBodyIsContext);
    check('stub shows how much is tucked away', /\+1/.test(foldInfo.stubBadge), foldInfo.stubBadge);
    check('sibling’s descendants are hidden', foldInfo.mushroomReplyHidden);
    check('tree centered/marked the clicked node', foldInfo.clickedFocused);

    // …and the page itself flips to that branch by clicking its own arrows.
    await page.waitForFunction(
      () => document.body.innerText.includes('Frascati'),
      { timeout: 20000, polling: 400 }
    );
    await sleep(400);
    const pageInfo = await page.evaluate(async () => {
      // Arrows are hover-mounted; summon them the way a user (or the
      // extension) would before reading the counter.
      for (const t of document.querySelectorAll('article')) {
        t.dispatchEvent(new MouseEvent('pointerover', { bubbles: true }));
      }
      await new Promise((r) => setTimeout(r, 100));
      return {
        thread: window.sim.snapshotThread().map((m) => m.text.slice(0, 120)),
        counter: document.querySelector('.branch-nav .counter')?.textContent,
      };
    });
    check('page switched to the clicked branch (wine answer visible)',
      pageInfo.thread.some((t) => t.includes('A crisp white wine')), JSON.stringify(pageInfo.thread));
    check('site arrows now read 1/2', pageInfo.counter === '1/2', pageInfo.counter);
    await flashSeen;
    check('target message scrolled to and flashed', flashed);
    conv = await waitForConv(
      (c) => c.activePath.length === 4 &&
        c.nodes[c.activePath[3]]?.text.includes('Frascati'),
      'active path follows the switched branch'
    );
    check('no phantom nodes from the arrow-driven re-renders', Object.keys(conv.nodes).length === 6,
      `got ${Object.keys(conv.nodes).length}`);
    await page.screenshot({ path: path.join(ART, 'focus-fold.png') });

    // ---- 6. Focus mode: auto-enable on too many leaves + pinned leaves ------
    console.log('\n[6] Focus mode auto-enables when one level gets crowded');
    await page.evaluate(() => window.btUnfoldAll()); // clear any focus from the click above
    await page.evaluate(() =>
      window.sim.edit(1, 'Is carbonara safe to eat with raw eggs?',
        'The eggs are gently cooked by the pasta heat; using pasteurized eggs removes any worry.', { openMs: 600 }));
    await waitForConv((c) => Object.keys(c.nodes).length >= 8, 'third branch captured');
    await page.evaluate(() =>
      window.sim.edit(1, 'What pasta shape suits carbonara best?',
        'Spaghetti is classic for carbonara, though rigatoni holds the sauce wonderfully too.', { openMs: 600 }));
    await waitForConv((c) => Object.keys(c.nodes).length >= 10, 'fourth branch captured');
    await page.evaluate(() =>
      window.sim.edit(1, 'Roughly how many calories are in carbonara?',
        'A restaurant portion of carbonara lands around 550 calories, depending mostly on the cheese.', { openMs: 600 }));
    await waitForConv((c) => Object.keys(c.nodes).length >= 12, 'fifth branch captured');

    await waitForShadow(
      () => window.btqa('.card[data-mode="stub"]').length >= 3,
      'focus mode auto-folds the crowd'
    );
    const autoFocus = await page.evaluate(() => ({
      focusOn: window.btq('.hbtn').classList.contains('on'),
      fullLeaves: window.btqa('.card[data-mode="full"]').length,
      stubs: window.btqa('.card[data-mode="stub"]').length,
    }));
    check('focus mode switched itself on (5 endings on one level)', autoFocus.focusOn);
    check('only the current path stays expanded', autoFocus.fullLeaves === 4,
      `full ${autoFocus.fullLeaves}`);
    check('the other branches fold to context stubs', autoFocus.stubs === 4, `stubs ${autoFocus.stubs}`);
    check('branch ending leads with what makes this path distinct',
      await page.evaluate(() =>
        [...window.btqa('.leafctx')].some((c) => /this is the path about/i.test(c.textContent))));
    check('folded stubs state their own distinct topic',
      await page.evaluate(() =>
        [...window.btqa('.card[data-mode="stub"] .body.ctx')].some((c) =>
          /path about|another path/i.test(c.textContent))));

    console.log('\n[6b] Starred nodes (via ⋯) stay visible in Focus');
    await page.evaluate(() => window.btUnfoldAll());
    await waitForShadow(() => window.btqa('.card[data-mode="full"]').length >= 12, 'all 12 expand again');
    await page.evaluate(() => window.btMenu('Frascati', 'star')); // ⋯ → Star
    check('starred card shows a ★ badge',
      await page.evaluate(() => !!window.btCard('Frascati')?.querySelector('.star-badge')));
    await page.evaluate(() => window.btFocus()); // ⋯-less: the header toggle → Focus
    await waitForShadow(() => window.btqa('.card[data-mode="stub"]').length >= 1, 'focus re-folds');
    const pinInfo = await page.evaluate(() => ({
      pinnedVisible: !!window.btCard('Frascati', 'full'),
      currentVisible: !!window.btCard('550 calories', 'full'),
      mushroomsFolded: !window.btCard('smoked mushrooms', 'full'),
    }));
    check('starred leaf stays fully visible in focus mode', pinInfo.pinnedVisible);
    check('current leaf stays fully visible in focus mode', pinInfo.currentVisible);
    check('unstarred sibling leaves fold away', pinInfo.mushroomsFolded);

    // ---- 7. Cancel → confirm → Stashed section ------------------------------
    console.log('\n[7] Cancelled/Stashed flow (with confirmation)');
    await page.evaluate(() => window.btUnfoldAll());
    await waitForShadow(() => window.btqa('.card[data-mode="full"]').length >= 12, 'expanded again');
    await page.evaluate(() => window.btMenu('raw eggs', 'disable')); // ⋯ → Disable
    const dialogInfo = await page.evaluate(() => ({
      open: !!window.btq('.dialog'),
      mentionsStashed: /Stashed/.test(window.btq('.dialog')?.textContent || ''),
      mentionsWebsiteSafe: /website/i.test(window.btq('.dialog')?.textContent || ''),
    }));
    check('cancelling asks for confirmation first', dialogInfo.open);
    check('confirmation explains the branch waits in Stashed', dialogInfo.mentionsStashed);
    check('confirmation reassures the website chat is untouched', dialogInfo.mentionsWebsiteSafe);
    await page.evaluate(() => window.btqa('.dialog .hbtn').find((b) => b.textContent === 'Keep it').click());
    check('“Keep it” backs out without stashing',
      await page.evaluate(() => !window.btq('.dialog')) &&
        Object.keys((await getConv()).stashed || {}).length === 0);

    await page.evaluate(() => window.btMenu('raw eggs', 'disable'));
    await page.evaluate(() => window.btqa('.dialog .hbtn').find((b) => b.textContent === 'Cancel branch').click());
    conv = await waitForConv((c) => Object.keys(c.stashed || {}).length === 1, 'stash flag persisted');
    check('branch is flagged stashed in storage (persisted)', Object.keys(conv.stashed).length === 1);
    const stashUi = await page.evaluate(() => {
      window.btqa('.hbtn').find((b) => /Stashed \(\d+\)/.test(b.textContent))?.click();
      return {
        button: window.btqa('.hbtn').find((b) => /Stashed/.test(b.textContent))?.textContent,
        cardGone: !window.btCard('raw eggs'),
        sectionItem: window.btq('.stash-item .stash-label')?.textContent || '',
        sectionTag: window.btq('.stash-item .stash-tag')?.textContent || '',
      };
    });
    check('cancelled branch disappears from the map', stashUi.cardGone);
    check('Stashed section counts it', stashUi.button === 'Stashed (1)', stashUi.button);
    check('Stashed section lists the branch', /raw eggs/i.test(stashUi.sectionItem), stashUi.sectionItem);
    check('entry is marked as Cancelled', /^Cancelled/.test(stashUi.sectionTag), stashUi.sectionTag);

    // ---- 8. Typing into a stashed branch: warn, restore, auto-restore -------
    console.log('\n[8] Writing in a cancelled branch → non-blocking warning');
    // The calories branch is the one currently on the page — cancel it.
    await page.evaluate(() => window.btMenu('550 calories', 'disable'));
    await page.evaluate(() => window.btqa('.dialog .hbtn').find((b) => b.textContent === 'Cancel branch').click());
    conv = await waitForConv((c) => Object.keys(c.stashed || {}).length === 2, 'second stash persisted');

    await page.click('#prompt-textarea');
    await page.type('#prompt-textarea', 'And what about adding cream?');
    await waitForShadow(() => !!window.btq('.toast.warn'), 'warning toast appears');
    const warnInfo = await page.evaluate(() => ({
      text: window.btq('.toast.warn')?.textContent || '',
      composerIntact: document.getElementById('prompt-textarea').innerText.includes('adding cream'),
    }));
    check('warning appears while typing', /cancelled/.test(warnInfo.text), warnInfo.text);
    check('warning is non-blocking (typing untouched)', warnInfo.composerIntact);
    await page.evaluate(() =>
      [...window.btq('.toast.warn').querySelectorAll('button')].find((b) => /Bring it back/.test(b.textContent)).click());
    conv = await waitForConv((c) => Object.keys(c.stashed || {}).length === 1, 'restore lifted the flag');
    check('“Bring it back now” restores the branch', !!(await page.evaluate(() => window.btCard('550 calories'))));

    console.log('\n[8b] Sending into a cancelled branch auto-restores it');
    await page.evaluate(() => window.btMenu('550 calories', 'disable'));
    await page.evaluate(() => window.btqa('.dialog .hbtn').find((b) => b.textContent === 'Cancel branch').click());
    await waitForConv((c) => Object.keys(c.stashed || {}).length === 2, 'stashed again');
    await page.evaluate(() =>
      window.sim.send('And what about adding cream to it?',
        'Cream is not traditional in carbonara — the silkiness should come from eggs and cheese alone.'));
    conv = await waitForConv(
      (c) => Object.keys(c.nodes).length >= 14 && Object.keys(c.stashed || {}).length === 1,
      'new content lifted the stash flag'
    );
    check('sending a message auto-restores the branch (new content never invisible)',
      Object.keys(conv.stashed).length === 1 && Object.keys(conv.nodes).length === 14,
      `stashed ${Object.keys(conv.stashed).length}, nodes ${Object.keys(conv.nodes).length}`);
    check('restored branch is back on the map',
      await page.evaluate(() => !!window.btCard('adding cream')));

    console.log('\n[8c] Restore from the Stashed section');
    await page.evaluate(() => {
      const btn = window.btqa('.hbtn').find((b) => /Stashed \(1\)/.test(b.textContent));
      if (!window.btq('.stash-item')) btn?.click();
      window.btqa('.stash-item .hbtn').find((b) => b.textContent === 'Bring back').click();
    });
    conv = await waitForConv((c) => Object.keys(c.stashed || {}).length === 0, 'stash emptied');
    check('“Bring back” in the Stashed section restores the branch',
      await page.evaluate(() => !!window.btCard('raw eggs')));

    // ---- 9. Toolbar toggle + hover opacity ----------------------------------
    console.log('\n[9] Toolbar toggle and hover behaviour');
    const tabId = await sw.evaluate(async (port) => {
      const tabs = await chrome.tabs.query({ url: `http://localhost:${port}/*` });
      return tabs[0]?.id;
    }, PORT);
    await sw.evaluate((id) => chrome.tabs.sendMessage(id, { type: 'BT_TOGGLE_OVERLAY' }), tabId);
    await sleep(300);
    check('toolbar click tucks the panel into a pill',
      await page.evaluate(() => window.btq('.panel').classList.contains('hidden') && !window.btq('.pill').classList.contains('hidden')));
    await sw.evaluate((id) => chrome.tabs.sendMessage(id, { type: 'BT_TOGGLE_OVERLAY' }), tabId);
    await sleep(300);
    check('toolbar click brings the panel back',
      await page.evaluate(() => !window.btq('.panel').classList.contains('hidden')));

    const rect = await page.evaluate(() => {
      const r = window.btq('.panel').getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + 24 };
    });
    await page.mouse.move(rect.x, rect.y);
    await sleep(500);
    check('overlay turns solid on hover',
      await page.evaluate(() => parseFloat(getComputedStyle(window.btq('.panel')).opacity) > 0.9));
    await page.mouse.move(10, 500);

    // ---- 10. Optional LLM summaries (OFF by default, BYO key) ---------------
    console.log('\n[10] Optional LLM summaries — off by default, opt-in with your own key');
    check('zero LLM requests in the default configuration (whole run so far)',
      llmStats.count === 0, `count ${llmStats.count}`);
    check('🤖 AI toggle is present and shows OFF by default',
      await page.evaluate(() => window.btqa('.hbtn').some((b) => /🤖 AI off/.test(b.textContent))));
    // Pressing 🤖 with no key yet sends you to Settings.
    await page.evaluate(() => window.btqa('.hbtn').find((b) => /🤖/.test(b.textContent)).click());
    check('pressing 🤖 with no key opens Settings to add one',
      await page.evaluate(() => !!window.btq('[data-testid="bt-llm-key"]')));

    await page.evaluate(() => window.btqa('.hbtn').find((b) => b.textContent === '⚙').click());
    check('settings dialog opens with a key field',
      await page.evaluate(() => !!window.btq('[data-testid="bt-llm-key"]')));
    check('settings explain the privacy trade-off honestly',
      await page.evaluate(() => /sent to OpenAI/.test(window.btq('.dialog')?.textContent || '')));

    // Point the worker at the mock endpoint (dev/test override survives the
    // dialog save because saves merge), then opt in like a user would.
    await sw.evaluate(
      (port) => chrome.storage.local.set({
        'bt:llm': { endpoint: `http://localhost:${port}/v1/chat/completions` },
      }),
      LLM_PORT
    );
    await page.evaluate(() => {
      window.btq('[data-testid="bt-llm-enable"]').click();
      window.btq('[data-testid="bt-llm-key"]').value = 'sk-test-123';
      window.btq('[data-testid="bt-llm-save"]').click();
    });
    await waitForShadow(
      () => [...window.btqa('.leafctx')].some((c) => c.textContent.includes('Mock AI summary')),
      'branch paragraphs upgrade to AI summaries'
    );
    check('upgraded paragraph is marked as AI-written',
      await page.evaluate(() =>
        [...window.btqa('.leafctx')].some((c) => c.dataset.ai === '1' && /your AI key/.test(c.title))));

    // Let the first wave finish (stable count for ~1.5s).
    let last = -1;
    for (let i = 0; i < 20; i++) {
      if (llmStats.count === last) break;
      last = llmStats.count;
      await sleep(1500);
    }
    const waveCount = llmStats.count;
    check('requests carry the user’s key as a bearer token',
      llmStats.requests.every((r) => r.auth === 'Bearer sk-test-123'),
      llmStats.requests[0]?.auth);
    const sampleBody = JSON.parse(llmStats.requests[0].body);
    check('requests contain the conversation material',
      JSON.stringify(sampleBody.messages).includes('carbonara'));
    check('requests use the chat-completions shape',
      typeof sampleBody.model === 'string' && Array.isArray(sampleBody.messages));
    // The harness feeds tree position, not just the node: the branched tree
    // has siblings, so at least one request must carry PARALLEL context.
    check('prompt harness includes parallel-branch context',
      llmStats.requests.some((r) => /PARALLEL PATHS/.test(r.body)),
      'no PARALLEL block seen');
    check('prompt harness labels ancestor context (ABOVE) or the path',
      llmStats.requests.some((r) => /ABOVE|THIS PATH|CONVERSATION BRANCH/.test(r.body)));

    // Re-render must hit the persisted cache, not re-bill the user.
    conv = await waitForConv((c) => Object.keys(c.llmCache || {}).length >= 1, 'summary cache persisted');
    await sw.evaluate((port) =>
      chrome.storage.local.get('bt:llm').then((o) =>
        chrome.storage.local.set({ 'bt:llm': { ...o['bt:llm'], nonce: Date.now() } })
      ), LLM_PORT);
    await sleep(2500);
    check('re-render reuses cached summaries (no new requests)', llmStats.count === waveCount,
      `was ${waveCount}, now ${llmStats.count}`);

    // The header 🤖 toggle turns AI off and back on, with clear feedback.
    console.log('\n[10c] The 🤖 header toggle flips AI on/off with visible feedback');
    check('🤖 shows ON while enabled',
      await page.evaluate(() => window.btqa('.hbtn').some((b) => /🤖 AI on/.test(b.textContent))));
    await page.evaluate(() => window.btqa('.hbtn').find((b) => /🤖/.test(b.textContent)).click());
    await waitForShadow(() => window.btqa('.hbtn').some((b) => /🤖 AI off/.test(b.textContent)), '🤖 flips to off');
    check('🤖 toggle turns AI OFF (button + a notice)',
      await page.evaluate(() => [...window.btqa('.toast')].some((t) => /off/i.test(t.textContent))));
    await page.evaluate(() => window.btqa('.hbtn').find((b) => /🤖/.test(b.textContent)).click());
    await waitForShadow(
      () => [...window.btqa('.toast')].some((t) => /AI summaries are on/i.test(t.textContent)),
      '🤖 turns AI on with a success notice'
    );
    check('🤖 toggle turns AI ON and confirms it worked', true);
    check('AI-written notes are marked with ✨ (ai-made)',
      await page.evaluate(() => window.btqa('.leafctx.ai-made, .body.ctx.ai-made').length > 0));

    // Turning it off falls back to on-device paragraphs, with no requests.
    await sleep(1500);
    const baseline = llmStats.count; // includes the 10c toggle-on probe
    await page.evaluate(() => window.btqa('.hbtn').find((b) => b.textContent === '⚙').click());
    await page.evaluate(() => {
      window.btq('[data-testid="bt-llm-enable"]').click(); // uncheck
      window.btq('[data-testid="bt-llm-save"]').click();
    });
    await waitForShadow(
      () => [...window.btqa('.leafctx')].every((c) => !c.textContent.includes('Mock AI summary')),
      'paragraphs fall back to on-device summaries'
    );
    await sleep(1000);
    check('disabled means disabled — no further requests', llmStats.count === baseline,
      `was ${baseline}, now ${llmStats.count}`);
    check('heuristic paragraph is back',
      await page.evaluate(() =>
        [...window.btqa('.leafctx')].some((c) => /ends with|conversation|path/i.test(c.textContent))));

    // A failing key is reported to the user, not swallowed.
    console.log('\n[10b] API errors are surfaced, not silent');
    llmStats.status = 401;
    await page.evaluate(() => window.btqa('.hbtn').find((b) => b.textContent === '⚙').click());
    await page.evaluate(() => {
      window.btq('[data-testid="bt-llm-enable"]').click(); // re-enable
      window.btq('[data-testid="bt-llm-key"]').value = 'sk-bad-key-999'; // new key → cache/errors reset
      window.btq('[data-testid="bt-llm-save"]').click();
    });
    // A brand-new message gives an uncached paragraph, so a request actually
    // goes out (and gets the 401) rather than being served from the cache.
    await page.evaluate(() =>
      window.sim.send('Does carbonara freeze well for later?',
        'Carbonara doesn’t freeze well — the egg sauce splits when reheated.'));
    await waitForShadow(
      () => [...window.btqa('.toast.warn')].some((t) => /AI summaries/i.test(t.textContent)),
      'a friendly error toast appears'
    );
    check('a rejected key shows a readable error (401)',
      await page.evaluate(() =>
        [...window.btqa('.toast.warn')].some((t) => /401|rejected the key/i.test(t.textContent))));
    // Back to a clean, disabled state for the following phases.
    llmStats.status = 200;
    await page.evaluate(() => window.btqa('.hbtn').find((b) => b.textContent === '⚙').click());
    await page.evaluate(() => {
      if (window.btq('[data-testid="bt-llm-enable"]').checked) window.btq('[data-testid="bt-llm-enable"]').click();
      window.btq('[data-testid="bt-llm-save"]').click();
    });
    await sleep(500);

    await page.screenshot({ path: path.join(ART, 'final-overlay.png') });
    console.log('  📸 screenshots → test/artifacts/focus-fold.png, final-overlay.png');

    // ---- 11. Saved maps manager: list all stored trees + delete any --------
    console.log('\n[11] Saved maps — list every stored map and delete any (like dev0)');
    // Create a SECOND stored conversation in another tab so the list has ≥2.
    const page2 = await browser.newPage();
    await page2.goto(`http://localhost:${PORT}/c/other-chat`, { waitUntil: 'networkidle2' });
    await page2.waitForFunction(() => window.sim, { timeout: 5000 });
    await page2.evaluate(() =>
      window.sim.send('A totally separate question about gardening', 'Water in the morning and mulch well.'));
    const OTHER_KEY = 'bt:conv:chatgpt:' + encodeURIComponent('/c/other-chat');
    await (async () => {
      for (let i = 0; i < 30; i++) {
        const o = await sw.evaluate((k) => chrome.storage.local.get(k), OTHER_KEY);
        if (o[OTHER_KEY] && Object.keys(o[OTHER_KEY].nodes).length >= 2) return;
        await sleep(500);
      }
      throw new Error('second conversation never stored');
    })();
    await page2.close();
    await page.bringToFront();

    await page.evaluate(() => window.btqa('.hbtn').find((b) => b.textContent === '🗑').click());
    await waitForShadow(() => window.btqa('[data-testid="bt-map-row"]').length >= 2, 'manager lists ≥2 maps');
    const mapsUi = await page.evaluate(() => ({
      rows: window.btqa('[data-testid="bt-map-row"]').length,
      hasCurrentMarker: window.btqa('.map-title').some((t) => t.textContent.startsWith('●')),
      websiteSafe: /website/i.test(window.btq('.dialog')?.textContent || ''),
      hasOther: window.btqa('.map-title').some((t) => /gardening|Untitled|other/i.test(t.textContent)),
    }));
    check('manager lists all saved maps (this one + the other)', mapsUi.rows >= 2, `rows ${mapsUi.rows}`);
    check('the current map is marked', mapsUi.hasCurrentMarker);
    check('manager says deleting doesn’t touch the website', mapsUi.websiteSafe);

    // Delete the OTHER conversation's map (two-step inline confirm).
    const otherStillThere = await sw.evaluate((k) => chrome.storage.local.get(k), OTHER_KEY);
    check('the other map is stored before deletion', !!otherStillThere[OTHER_KEY]);
    await page.evaluate(() => {
      const row = window
        .btqa('[data-testid="bt-map-row"]')
        .find((r) => !r.querySelector('.map-title').textContent.startsWith('●'));
      row.querySelector('.hbtn.danger').click(); // Delete
    });
    await page.evaluate(() =>
      window.btqa('[data-testid="bt-map-row"]')
        .map((r) => r.querySelector('.hbtn.danger'))
        .filter((b) => b && b.textContent === 'Yes')[0]
        ?.click());
    await (async () => {
      for (let i = 0; i < 20; i++) {
        const o = await sw.evaluate((k) => chrome.storage.local.get(k), OTHER_KEY);
        if (!o[OTHER_KEY]) return;
        await sleep(300);
      }
      throw new Error('other map was not deleted');
    })();
    check('deleting a map removes it from storage', true);
    check('the current conversation’s map is untouched',
      Object.keys((await getConv()).nodes).length >= 2);

    // Delete the CURRENT map too — it clears and rebuilds from the page.
    const preCurrent = await getConv();
    await page.evaluate(() => {
      const row = window
        .btqa('[data-testid="bt-map-row"]')
        .find((r) => r.querySelector('.map-title').textContent.startsWith('●'));
      row.querySelector('.hbtn.danger').click();
    });
    await page.evaluate(() =>
      window.btqa('[data-testid="bt-map-row"]')
        .map((r) => r.querySelector('.hbtn.danger'))
        .filter((b) => b && b.textContent === 'Yes')[0]
        ?.click());
    const forkCount = (c) => {
      const byParent = {};
      for (const n of Object.values(c.nodes)) byParent[n.parentId] = (byParent[n.parentId] || 0) + 1;
      return Object.values(byParent).filter((k) => k > 1).length;
    };
    const cleared = await waitForConv(
      (c) => forkCount(c) === 0 && Object.keys(c.nodes).length < Object.keys(preCurrent.nodes).length,
      'current map cleared and rebuilt linear'
    );
    check('deleting the current map wipes its branches', forkCount(cleared) === 0);
    check('the map then rebuilds from the page', await page.evaluate(() => window.btqa('.card').length >= 2));

    // ---- 12. Refresh (🔄) rebuilds in place — no page reload ---------------
    console.log('\n[12] Refresh button rebuilds the map without reloading the page');
    check('refresh button rebuilds (tooltip says so, no “reload” wording)',
      await page.evaluate(() => {
        const b = window.btqa('.hbtn').find((x) => x.textContent === '🔄');
        return !!b && /rebuild/i.test(b.getAttribute('title') || '');
      }));
    await page.evaluate(() => (window.__btSentinel = 'kept'));
    await page.evaluate(() => window.btqa('.hbtn').find((b) => b.textContent === '🔄').click());
    await sleep(1500);
    const rebuilt = await page.evaluate(() => ({
      sentinel: window.__btSentinel, // survives ⇒ the page did NOT reload
      cards: window.btqa('.card').length,
      toast: [...window.btqa('.toast')].some((t) => /rebuilt/i.test(t.textContent)),
    }));
    check('refresh does NOT reload the page (tree rebuilt in place)', rebuilt.sentinel === 'kept',
      JSON.stringify(rebuilt));
    check('refresh keeps the map on screen', rebuilt.cards >= 2);
    check('refresh confirms with a “rebuilt” notice', rebuilt.toast);

    // The build-reload now lives in ⚙ Settings; verify it's there and wired
    // (using the bt:skipReload seam so runtime.reload() can't wedge the CDP).
    console.log('\n[12b] “Load the newest version” in Settings triggers a build reload');
    await sw.evaluate(() => chrome.storage.local.set({ 'bt:skipReload': true }));
    await sw.evaluate(() => chrome.storage.local.remove('bt:reloadTab'));
    await page.evaluate(() => window.btqa('.hbtn').find((b) => b.textContent === '⚙').click());
    const reloadBtnPresent = await page.evaluate(() =>
      window.btqa('.dialog .hbtn').some((b) => /newest version/i.test(b.textContent)));
    check('Settings offers “Load the newest version”', reloadBtnPresent);
    await page.evaluate(() =>
      window.btqa('.dialog .hbtn').find((b) => /newest version/i.test(b.textContent)).click());
    const flagged = await (async () => {
      for (let i = 0; i < 20; i++) {
        const o = await sw.evaluate(() => chrome.storage.local.get('bt:reloadTab'));
        if (o['bt:reloadTab'] != null) return o['bt:reloadTab'];
        await sleep(300);
      }
      return null;
    })();
    check('it asks the worker to reload the extension and flags this tab', flagged != null,
      `flag: ${flagged}`);
    await sw.evaluate(() => chrome.storage.local.remove('bt:skipReload'));

    // ---- 13. Long conversations that lazy-load (the production bug) --------
    // Real ChatGPT renders only the TAIL of a long chat when you open it, and
    // mounts earlier turns as you scroll up. A snapshot is therefore a SLICE of
    // the path, not the whole path — integrating it from the root fabricates a
    // second root chain ("multiple roots", branches wired to unrelated ones).
    console.log('\n[13] Lazy-loaded long conversation must not fabricate roots');
    const LAZY_KEY = 'bt:conv:chatgpt:' + encodeURIComponent('/c/lazy-chat');
    const lazy = await browser.newPage();
    await lazy.goto(`http://localhost:${PORT}/c/lazy-chat`, { waitUntil: 'networkidle2' });
    await lazy.waitForFunction(() => window.sim, { timeout: 5000 });
    const getLazy = async () =>
      (await sw.evaluate((k) => chrome.storage.local.get(k), LAZY_KEY))[LAZY_KEY] || null;
    const waitLazy = async (pred, label, ms = 25000) => {
      const start = Date.now();
      while (Date.now() - start < ms) {
        const c = await getLazy();
        if (c && pred(c)) return c;
        await sleep(500);
      }
      return await getLazy();
    };
    const rootsOf = (c) => Object.values(c.nodes).filter((n) => n.parentId === 'root');
    const forksIn = (c) => {
      const byParent = {};
      for (const n of Object.values(c.nodes)) byParent[n.parentId] = (byParent[n.parentId] || 0) + 1;
      return Object.values(byParent).filter((k) => k > 1).length;
    };

    // A 5-exchange conversation exists on the site, but only the tail is mounted.
    await lazy.evaluate(() => {
      window.sim.buildLong(5, 'roadmap');
      return window.sim.showSlice(6, 10); // last 4 turns only — like reopening it
    });
    let lz = await waitLazy((c) => Object.keys(c.nodes).length >= 4, 'tail slice captured');
    check('tail-only slice is captured', lz && Object.keys(lz.nodes).length >= 4,
      `nodes ${lz ? Object.keys(lz.nodes).length : 0}`);

    // Now the user scrolls to the top: the whole thread mounts.
    await lazy.evaluate(() => window.sim.showSlice(0, 10));
    lz = await waitLazy((c) => Object.keys(c.nodes).length >= 10, 'full thread captured');
    check('after scrolling up, the full thread is captured',
      lz && Object.keys(lz.nodes).length >= 10, `nodes ${lz ? Object.keys(lz.nodes).length : 0}`);
    check('the conversation still has exactly ONE root (no fabricated roots)',
      rootsOf(lz).length === 1, `roots: ${rootsOf(lz).length}`);
    check('no duplicated turns — the tree is the 10 real messages',
      Object.keys(lz.nodes).length === 10, `nodes ${Object.keys(lz.nodes).length}`);
    check('a linear chat stays linear (no phantom branches)', forksIn(lz) === 0,
      `forks ${forksIn(lz)}`);

    // Virtualization can drop turns again (scroll back down) — still no new root.
    await lazy.evaluate(() => window.sim.showSlice(4, 10));
    await sleep(3000);
    lz = await getLazy();
    check('a later partial slice does not fabricate another root',
      rootsOf(lz).length === 1 && Object.keys(lz.nodes).length === 10,
      `roots ${rootsOf(lz).length}, nodes ${Object.keys(lz.nodes).length}`);
    await lazy.close();

    // 13b. The stitcher must not eat a REAL first message that repeats later.
    console.log('\n[13b] A short first message repeated later is not swallowed');
    const REP_KEY = 'bt:conv:chatgpt:' + encodeURIComponent('/c/repeat-chat');
    const rep = await browser.newPage();
    await rep.goto(`http://localhost:${PORT}/c/repeat-chat`, { waitUntil: 'networkidle2' });
    await rep.waitForFunction(() => window.sim, { timeout: 5000 });
    await rep.evaluate(async () => {
      await window.sim.send('ok', 'Sure — what would you like to do first?', { thinkMs: 200 });
      await window.sim.send('Tell me about pasta shapes for a thick sauce', 'Rigatoni and paccheri hold thick sauces best.', { thinkMs: 200 });
      await window.sim.send('ok', 'Great — anything else you want to cover?', { thinkMs: 200 });
    });
    const getRep = async () =>
      (await sw.evaluate((k) => chrome.storage.local.get(k), REP_KEY))[REP_KEY] || null;
    let rc = null;
    for (let i = 0; i < 40; i++) {
      rc = await getRep();
      if (rc && Object.keys(rc.nodes).length >= 6) break;
      await sleep(500);
    }
    check('a repeated short first message keeps the chat intact (6 nodes, 1 root, linear)',
      rc && Object.keys(rc.nodes).length === 6 &&
        Object.values(rc.nodes).filter((n) => n.parentId === 'root').length === 1 &&
        forksIn(rc) === 0,
      rc ? `nodes ${Object.keys(rc.nodes).length}, roots ${Object.values(rc.nodes).filter((n) => n.parentId === 'root').length}, forks ${forksIn(rc)}` : 'no conv');
    await rep.close();
    await page.bringToFront();

    console.log('  📸 screenshots → test/artifacts/focus-fold.png, final-overlay.png');
  } finally {
    await browser.close();
    server.close();
    llmServer.close();
  }

  console.log(failures === 0 ? '\nALL E2E CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error('E2E run failed:', e);
  process.exit(1);
});
