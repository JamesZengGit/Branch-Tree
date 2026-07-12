// Word-level diff (LCS) used by the response comparison view.

const MAX_TOKENS = 1200;

function tokenize(text) {
  return (text || '').split(/(\s+)/).filter((t) => t.length > 0);
}

/**
 * Diff two texts at the word level.
 * @returns {{ops: Array<{op:'same'|'add'|'del', text:string}>, truncated: boolean}}
 *   'del' = only in a, 'add' = only in b.
 */
export function diffWords(a, b) {
  let ta = tokenize(a);
  let tb = tokenize(b);
  const truncated = ta.length > MAX_TOKENS || tb.length > MAX_TOKENS;
  ta = ta.slice(0, MAX_TOKENS);
  tb = tb.slice(0, MAX_TOKENS);

  const n = ta.length;
  const m = tb.length;
  // LCS length table, row-major (n+1) x (m+1)
  const width = m + 1;
  const table = new Uint16Array((n + 1) * width);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      table[i * width + j] =
        ta[i] === tb[j]
          ? table[(i + 1) * width + j + 1] + 1
          : Math.max(table[(i + 1) * width + j], table[i * width + j + 1]);
    }
  }

  const raw = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (ta[i] === tb[j]) {
      raw.push({ op: 'same', text: ta[i] });
      i++;
      j++;
    } else if (table[(i + 1) * width + j] >= table[i * width + j + 1]) {
      raw.push({ op: 'del', text: ta[i++] });
    } else {
      raw.push({ op: 'add', text: tb[j++] });
    }
  }
  while (i < n) raw.push({ op: 'del', text: ta[i++] });
  while (j < m) raw.push({ op: 'add', text: tb[j++] });

  // Merge consecutive runs of the same op.
  const ops = [];
  for (const r of raw) {
    const last = ops[ops.length - 1];
    if (last && last.op === r.op) last.text += r.text;
    else ops.push({ ...r });
  }
  return { ops, truncated };
}

/** Quick at-a-glance stats for a message, shown next to each compare pane. */
export function textStats(text) {
  const words = (text.match(/\S+/g) || []).length;
  const numbers = (text.match(/\b\d[\d,]*(?:\.\d+)?\b/g) || []).length;
  const codeBlocks = (text.match(/```/g) || []).length / 2 | 0;
  return {
    words,
    readMinutes: Math.max(1, Math.round(words / 200)),
    numbers,
    codeBlocks,
  };
}
