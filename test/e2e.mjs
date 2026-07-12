// End-to-end test: loads the real extension into the system Chromium
// (headless) against a mock ChatGPT page and verifies the branch tree that
// lands in chrome.storage.local — no desktop Chrome needed.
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
const CHROMIUM =
  process.env.CHROMIUM_PATH || '/snap/bin/chromium';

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
  for (const item of ['manifest.json', 'background', 'content', 'sidepanel', 'lib', 'icons']) {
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

async function main() {
  mkdirSync(ART, { recursive: true });
  const extDir = buildExtension();
  const server = await startServer();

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
    ],
  });

  try {
    const swTarget = await browser.waitForTarget(
      (t) => t.type() === 'service_worker' && t.url().includes('service-worker.js'),
      { timeout: 20000 }
    );
    const sw = await swTarget.worker();
    const extId = new URL(swTarget.url()).host;
    console.log('Extension loaded:', extId);

    const getStorage = () => sw.evaluate(() => chrome.storage.local.get(null));
    const getConv = async () => {
      const all = await getStorage();
      const key = Object.keys(all).find((k) => k.startsWith('conv:chatgpt:'));
      return key ? all[key] : null;
    };
    const waitForConv = async (predicate, label, timeoutMs = 15000) => {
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

    // ---- 1. First exchange: streaming + "Thinking" placeholder -------------
    console.log('\n[1] First exchange (streaming, Thinking placeholder)');
    await page.evaluate(() => window.sim.send('Hello there', 'Hi James! What are we working on today?'));
    let conv = await waitForConv((c) => Object.keys(c.nodes).length >= 2, 'first exchange captured');
    check('captures exactly 2 nodes', Object.keys(conv.nodes).length === 2,
      `got ${Object.keys(conv.nodes).length}`);
    check('no "Thinking" node', nodesBy(conv, (n) => /^thinking$/i.test(n.text.trim())).length === 0);
    check('reply text is final (not a partial stream)',
      nodesBy(conv, (n) => n.role === 'assistant')[0]?.text.includes('working on today?'));

    // ---- 2. Second exchange with a thought-process collapsible -------------
    console.log('\n[2] Second exchange (thought-process block in the reply)');
    await page.evaluate(() =>
      window.sim.send('Second question', 'Answer to the second question, with details.', { withThinkingBlock: true }));
    conv = await waitForConv((c) => Object.keys(c.nodes).length >= 4, 'second exchange captured');
    check('4 nodes, linear', Object.keys(conv.nodes).length === 4, `got ${Object.keys(conv.nodes).length}`);
    check('thought process stripped from capture',
      !JSON.stringify(conv.nodes).includes('SECRET REASONING'));

    // ---- 3. Edit a prompt with the edit box left open ----------------------
    console.log('\n[3] Edit message (edit box open 3s, then branch)');
    const branchA = await page.evaluate(() => window.sim.snapshotThread());
    await page.evaluate(() =>
      window.sim.edit(1, 'A different second question', 'Fresh answer for the edited question.'));
    conv = await waitForConv((c) => Object.keys(c.nodes).length >= 6, 'edited branch captured');
    const firstReply = nodesBy(conv, (n) => n.role === 'assistant' && n.text.includes('working on today?'))[0];
    check('6 nodes total', Object.keys(conv.nodes).length === 6, `got ${Object.keys(conv.nodes).length}`);
    check('edit created a sibling branch (2 children under first reply)',
      childrenOf(conv, firstReply.id).length === 2,
      `got ${childrenOf(conv, firstReply.id).length}`);
    check('no assistant-under-assistant artifact',
      nodesBy(conv, (n) => n.role === 'assistant' && conv.nodes[n.parentId]?.role === 'assistant').length === 0);

    // ---- 4. Switch back to the original branch (slow re-render) ------------
    console.log('\n[4] Branch switch (progressive re-render, 1s per turn)');
    await page.evaluate((msgs) => window.sim.replaceThread(msgs), branchA);
    await sleep(9000); // 4 turns × 1s render + debounce + stability window
    conv = await getConv();
    check('no new nodes from the transition', Object.keys(conv.nodes).length === 6,
      `got ${Object.keys(conv.nodes).length}`);
    const tail = conv.nodes[conv.activePath[conv.activePath.length - 1]];
    check('active path follows the restored branch',
      conv.activePath.length === 4 && tail?.text.includes('second question, with details'),
      `path len ${conv.activePath.length}, tail "${tail?.text.slice(0, 40)}"`);

    // ---- 5. Locate + insert round-trips ------------------------------------
    console.log('\n[5] Locate on page & insert into composer');
    const tabMap = (await getStorage()).tabMap || {};
    const tabId = Number(Object.keys(tabMap)[0]);
    const locate = await sw.evaluate(
      (id) => chrome.tabs.sendMessage(id, { type: 'LOCATE_MESSAGE', text: 'Hello there' }), tabId);
    check('locate finds the message', locate?.ok === true, JSON.stringify(locate));
    check('message is highlighted on the page',
      await page.evaluate(() => !!document.querySelector('.branchboard-highlight')));
    const insert = await sw.evaluate(
      (id) => chrome.tabs.sendMessage(id, { type: 'INSERT_PROMPT', text: 'Prompt from Branchboard' }), tabId);
    check('insert reports ok', insert?.ok === true, JSON.stringify(insert));
    check('composer contains the inserted prompt',
      await page.evaluate(() => document.getElementById('prompt-textarea').innerText.includes('Prompt from Branchboard')));

    // ---- 6. Side panel renders the tree -------------------------------------
    console.log('\n[6] Side panel UI');
    const panel = await browser.newPage();
    await panel.setViewport({ width: 420, height: 800 });
    await panel.goto(`chrome-extension://${extId}/sidepanel/panel.html`, { waitUntil: 'networkidle2' });
    await sleep(1500);
    const ui = await panel.evaluate(() => ({
      cards: document.querySelectorAll('.node-card').length,
      branchLabels: document.querySelectorAll('.branch-label').length,
      convName: document.getElementById('convSelect')?.selectedOptions[0]?.textContent || '',
    }));
    check('tree renders all 6 messages', ui.cards === 6, `got ${ui.cards}`);
    check('branch labels shown', ui.branchLabels === 2, `got ${ui.branchLabels}`);
    check('conversation listed as ChatGPT', ui.convName.includes('[ChatGPT]'), ui.convName);
    await panel.screenshot({ path: path.join(ART, 'panel.png') });
    console.log('  📸 panel screenshot → test/artifacts/panel.png');
  } finally {
    await browser.close();
    server.close();
  }

  console.log(failures === 0 ? '\nALL E2E CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error('E2E run failed:', e);
  process.exit(1);
});
