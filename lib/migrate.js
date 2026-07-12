// Builds the prompt used when migrating a message (with its branch context)
// from one model's conversation into another model's chat box.
// Shared by the background worker (to perform the migration) and the side
// panel (to preview it).

export const PLATFORM_NAMES = { chatgpt: 'ChatGPT', claude: 'Claude', grok: 'Grok' };

const normalize = (t) => (t || '').replace(/\s+/g, ' ').trim();

/** Path from the root to nodeId, inclusive, as an array of nodes. */
export function pathToNode(state, nodeId) {
  const path = [];
  let cur = state.nodes[nodeId];
  while (cur) {
    path.unshift(cur);
    cur = state.nodes[cur.parentId];
  }
  return path;
}

export function buildMigrationText(state, nodeId, includeContext) {
  const path = pathToNode(state, nodeId);
  const target = path[path.length - 1];
  if (!target) return '';
  if (!includeContext || path.length === 1) return target.text;

  const from = PLATFORM_NAMES[state.platform] || state.platform;
  const lines = [`Context — earlier conversation (carried over from ${from}):`, ''];
  let budget = 7000;
  const rendered = [];
  // Keep the most recent context when the branch is long.
  for (let i = path.length - 2; i >= 0; i--) {
    const n = path[i];
    const speaker = n.role === 'user' ? 'Me' : from;
    let text = normalize(n.text);
    if (text.length > 700) text = text.slice(0, 700) + ' […]';
    const line = `${speaker}: ${text}`;
    if (budget - line.length < 0) {
      rendered.unshift('[earlier messages omitted]');
      break;
    }
    budget -= line.length;
    rendered.unshift(line);
  }
  lines.push(...rendered, '', '---', '');
  lines.push(
    target.role === 'user'
      ? `Given that context, please answer this:\n${target.text}`
      : `${from} answered:\n"${normalize(target.text).slice(0, 1500)}"\n\nPlease give your own independent answer to the last question in the context above, then note where you agree or disagree with that answer.`
  );
  return lines.join('\n');
}
