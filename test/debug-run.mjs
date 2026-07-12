// Instrumented variant of the e2e phases 1–2 for diagnosing capture issues.
import { readFileSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TMP = path.join(ROOT, 'test', '.tmp');
const PORT = 8917;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const html = readFileSync(path.join(ROOT, 'test', 'mock-chatgpt.html'));
const server = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(html);
});
await new Promise((r) => server.listen(PORT, r));

const browser = await puppeteer.launch({
  executablePath: '/snap/bin/chromium',
  headless: true,
  userDataDir: path.join(TMP, 'profile-debug'),
  args: [
    `--disable-extensions-except=${path.join(TMP, 'ext')}`,
    `--load-extension=${path.join(TMP, 'ext')}`,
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

  // Log everything that reaches the service worker.
  await sw.evaluate(() => {
    chrome.runtime.onMessage.addListener((msg) => {
      console.log(
        '[SW got]',
        msg.type,
        msg.type === 'SNAPSHOT' ? `${msg.messages.length} msgs: ` +
          msg.messages.map((m) => m.role[0] + ':' + m.text.slice(0, 25)).join(' | ') : ''
      );
    });
  });
  swTarget.page?.(); // noop
  sw.on?.('console', () => {});
  // Puppeteer worker console:
  const swCdp = await swTarget.createCDPSession();
  await swCdp.send('Runtime.enable');
  swCdp.on('Runtime.consoleAPICalled', (e) => {
    console.log('SW>', e.args.map((a) => a.value ?? a.description ?? '').join(' '));
  });
  swCdp.on('Runtime.exceptionThrown', (e) => {
    console.log('SW EXCEPTION>', e.exceptionDetails.text, e.exceptionDetails.exception?.description);
  });

  const page = await browser.newPage();
  page.on('console', (m) => console.log('PAGE>', m.text()));
  page.on('pageerror', (e) => console.log('PAGE ERROR>', e.message));
  await page.goto(`http://localhost:${PORT}/c/dbg1`, { waitUntil: 'networkidle2' });
  await page.waitForFunction(() => window.sim);

  console.log('--- phase 1: send hello');
  await page.evaluate(() => window.sim.send('Hello there', 'Hi James! What are we working on today?'));
  await sleep(4000);
  console.log('storage nodes:', await sw.evaluate(async () => {
    const all = await chrome.storage.local.get(null);
    const k = Object.keys(all).find((x) => x.startsWith('conv:'));
    return k ? Object.values(all[k].nodes).map((n) => n.role[0] + ':' + n.text.slice(0, 25)) : 'none';
  }));

  console.log('--- phase 2: send with thinking block');
  await page.evaluate(() =>
    window.sim.send('Second question', 'Answer to the second question, with details.', { withThinkingBlock: true }));
  await sleep(6000);
  console.log('page thread now:', await page.evaluate(() => window.sim.snapshotThread()));
  console.log('storage nodes:', await sw.evaluate(async () => {
    const all = await chrome.storage.local.get(null);
    const k = Object.keys(all).find((x) => x.startsWith('conv:'));
    return k ? Object.values(all[k].nodes).map((n) => n.role[0] + ':' + n.text.slice(0, 25)) : 'none';
  }));
} finally {
  await browser.close();
  server.close();
}
