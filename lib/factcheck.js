// Heuristic claim detection. The extension has no server and no API key, so it
// cannot verify claims itself — instead it finds statements that are the kind
// of thing worth double-checking (numbers, dates, superlatives, citations,
// absolute language) and surfaces them for the user to confirm or dispute,
// with a ready-made web search for each one.

const DETECTORS = [
  {
    type: 'statistic',
    label: 'Contains a specific number or statistic',
    re: /\b\d[\d,]*(?:\.\d+)?\s*(?:%|percent|million|billion|trillion|km|miles|kg|pounds|tons|GB|TB|MB)\b/i,
  },
  {
    type: 'date',
    label: 'Makes a claim tied to a specific year',
    re: /\b(?:in|since|by|as of|until|from|before|after)\s+(?:1[6-9]|20)\d{2}\b/i,
  },
  {
    type: 'superlative',
    label: 'Uses a superlative ("first", "largest", "only"…)',
    re: /\bthe\s+(?:\w{3,}est|first|last|only|best|worst|most\s+\w+|least\s+\w+)\b/i,
  },
  {
    type: 'citation',
    label: 'References a study, source or authority',
    re: /\b(?:according to|a study|studies (?:show|found|suggest)|research (?:shows|found|suggests)|reported by|survey (?:found|shows)|experts (?:say|agree))\b/i,
  },
  {
    type: 'certainty',
    label: 'States something as absolute fact',
    re: /\b(?:always|never|guaranteed|impossible|definitely|undoubtedly|proven|scientifically proven|no evidence|every single)\b/i,
  },
];

const MAX_CLAIMS_PER_MESSAGE = 6;
const MAX_EXCERPT = 220;

/** Split text into rough sentences, keeping them reasonably sized. */
function sentences(text) {
  return text
    .replace(/```[\s\S]*?```/g, ' ') // ignore code blocks
    .split(/(?<=[.!?])\s+|\n+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 25 && s.length < 600);
}

function hashKey(str) {
  let h = 5381;
  for (let i = 0; i < str.length; i++) h = ((h << 5) + h + str.charCodeAt(i)) >>> 0;
  return h.toString(36);
}

/**
 * Extract checkable claims from a message.
 * @param {string} text
 * @returns {Array<{key:string,type:string,reason:string,excerpt:string,searchQuery:string}>}
 */
export function extractClaims(text) {
  if (!text || text.length < 40) return [];
  const claims = [];
  const seen = new Set();

  for (const sentence of sentences(text)) {
    for (const det of DETECTORS) {
      if (!det.re.test(sentence)) continue;
      const excerpt =
        sentence.length > MAX_EXCERPT ? sentence.slice(0, MAX_EXCERPT) + '…' : sentence;
      const key = det.type + ':' + hashKey(excerpt.toLowerCase());
      if (seen.has(key)) continue;
      seen.add(key);
      claims.push({
        key,
        type: det.type,
        reason: det.label,
        excerpt,
        searchQuery: excerpt.replace(/["'`*_#]/g, '').slice(0, 120),
      });
      break; // one claim per sentence — first detector wins
    }
    if (claims.length >= MAX_CLAIMS_PER_MESSAGE) break;
  }
  return claims;
}

/**
 * Re-extract claims for a node's current text while preserving the review
 * status of claims the user has already handled.
 */
export function refreshClaims(node) {
  const found = extractClaims(node.text || '');
  const prev = node.claims || [];
  node.claims = found.map((c) => {
    const old = prev.find((p) => p.key === c.key);
    return { ...c, status: old ? old.status : 'pending' };
  });
}
