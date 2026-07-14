// Optional LIVE check of the bring-your-own-key summaries path against the
// real OpenAI API. This is the dev-side home of .env: put OPENAI_API_KEY in
// the repo-root .env (gitignored, never committed) and run
//
//   npm run test:live
//
// It sends one tiny branch-summary request shaped exactly like the one the
// extension's background worker makes, and prints the completion. Skips
// cleanly (exit 0) when no key is configured so offline/CI runs stay green.
// The extension itself never reads .env — users paste their key into the
// overlay's ⚙ settings instead.

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

let key = (process.env.OPENAI_API_KEY || '').trim();
if (!key) {
  try {
    key = (readFileSync(path.join(ROOT, '.env'), 'utf8').match(/^OPENAI_API_KEY=(.+)$/m)?.[1] || '')
      .trim()
      .replace(/^["']|["']$/g, '');
  } catch {
    /* no .env file */
  }
}
if (!key) {
  console.log('No OPENAI_API_KEY in .env or the environment — skipping the live summary check.');
  process.exit(0);
}

// Mirrors background/service-worker.js: same endpoint, model, and prompt shape.
const res = await fetch('https://api.openai.com/v1/chat/completions', {
  method: 'POST',
  headers: { 'content-type': 'application/json', authorization: 'Bearer ' + key },
  body: JSON.stringify({
    model: 'gpt-4o-mini',
    temperature: 0.3,
    max_tokens: 160,
    messages: [
      {
        role: 'system',
        content:
          'You describe one path of a branching chat so the reader can pick the thread back up. ' +
          'Reply with 2-3 short plain sentences covering: what the path is about, where it split off ' +
          '(if noted), and where it left off. No jargon, no preamble.',
      },
      {
        role: 'user',
        content:
          '(This path split off at step 3, option 2 of 2.)\n' +
          'User: How do I cook pasta carbonara properly at home?\n' +
          'Assistant: Carbonara basics: guanciale, eggs, pecorino. Toss off the heat.\n' +
          'User: Can you make carbonara vegetarian instead?\n' +
          'Assistant: Swap the guanciale for smoked mushrooms and keep the eggs and cheese.',
      },
    ],
  }),
  signal: AbortSignal.timeout(20000),
});

if (!res.ok) {
  console.error(`OpenAI API error ${res.status}: ${(await res.text()).slice(0, 300)}`);
  process.exit(1);
}
const data = await res.json();
const text = data.choices?.[0]?.message?.content?.trim();
if (!text) {
  console.error('Empty completion:', JSON.stringify(data).slice(0, 300));
  process.exit(1);
}
console.log('Live summary OK →', text);
