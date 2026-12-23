/**
 * smartSearch.js
 *
 * High-precision Spanish-aware fuzzy search utilities for Iris Bellezas.
 * Goals:
 * - Accent / diacritic insensitive ("acrílico" === "acrilico")
 * - Spanish gender & plural tolerant ("mixto" <-> "mixta" <-> "mixtos" <-> "mixtas", "esmaltes" <-> "esmalte")
 * - Punctuation and symbol tolerant
 * - Token-order tolerant with strong multi-token coverage weighting
 * - NEVER allows 1-letter tokens (like "B" or "T" in variant codes) to match long query words
 * - NEVER double-counts groupName/variantLabel over name or penalizes empty secondary fields
 */

export function normalizeText(str) {
  if (str === null || str === undefined) return '';
  let s = String(str).toLowerCase();
  if (s.normalize) s = s.normalize('NFD');
  s = s.replace(/[\u0300-\u036f]/g, '');
  s = s.replace(/[^a-z0-9\s]/g, ' ');
  s = s.replace(/\s+/g, ' ').trim();
  return s;
}

export function tokenize(str) {
  const n = normalizeText(str);
  if (!n) return [];
  return n.split(' ').filter(Boolean);
}

/**
 * Lightweight Spanish stemmer for common plural & gender endings so
 * "mixto" <-> "mixta" <-> "mixtos" <-> "mixtas", "rojo" <-> "roja",
 * "esmaltes" <-> "esmalte", "uñas" <-> "uña" match seamlessly.
 */
export function spanishStem(token) {
  let t = String(token || '');
  if (t.length < 4 || /^\d+$/.test(t)) return t;
  // Strip plural suffix first
  if (t.length >= 5 && t.endsWith('es') && !/[aeiou]es$/.test(t)) {
    t = t.slice(0, -2);
  } else if (t.length >= 4 && t.endsWith('s')) {
    t = t.slice(0, -1);
  }
  // Normalize final gender vowel o/a on words >= 4 chars (mixto/mixta -> mixt)
  if (t.length >= 4 && (t.endsWith('o') || t.endsWith('a'))) {
    t = t.slice(0, -1);
  }
  return t;
}

function levenshtein(a, b) {
  if (a === b) return 0;
  const la = a.length;
  const lb = b.length;
  if (la === 0) return lb;
  if (lb === 0) return la;
  const prev = new Array(lb + 1);
  const cur = new Array(lb + 1);
  for (let j = 0; j <= lb; j++) prev[j] = j;
  for (let i = 1; i <= la; i++) {
    cur[0] = i;
    const ai = a.charAt(i - 1);
    for (let j = 1; j <= lb; j++) {
      const cost = ai === b.charAt(j - 1) ? 0 : 1;
      let v = prev[j] + 1;
      const ins = cur[j - 1] + 1;
      if (ins < v) v = ins;
      const sub = prev[j - 1] + cost;
      if (sub < v) v = sub;
      cur[j] = v;
    }
    for (let j = 0; j <= lb; j++) prev[j] = cur[j];
  }
  return cur[lb];
}

/**
 * Scores a single query token against a single item token.
 * Strict guards prevent short 1-2 char item tokens (e.g. "b", "t", "ml")
 * from falsely matching unrelated longer query words (e.g. "builder").
 */
function scoreTokenPair(q, qStem, t, tStem) {
  if (!q || !t) return 0;

  // 1. Exact match
  if (t === q) return 100;

  // 2. Spanish gender/plural stem equivalence (mixto <-> mixta, esmaltes <-> esmalte)
  if (q.length >= 4 && t.length >= 4 && qStem === tStem) {
    return 94;
  }

  // 3. Item token starts with query token (user typing prefix: "buil" -> "builder", "mon" -> "monbray")
  if (t.startsWith(q)) {
    // Avoid 1-char query matching tons of words too strongly unless query is actually 1 char
    const ratio = q.length / t.length;
    return 72 + Math.round(ratio * 18); // 72..90
  }

  // 4. Query starts with item token ONLY when item token is substantial (>= 4 chars and >= 70% of query)
  // e.g. query "esmaltes" starts with "esmalte", NOT "builder" starting with "b"!
  if (t.length >= 4 && q.startsWith(t) && t.length / q.length >= 0.7) {
    return 76;
  }

  // 5. Substring inside item token (only when query >= 3 chars, e.g. "glow" inside "maxglow")
  if (q.length >= 3 && t.includes(q)) {
    const ratio = q.length / t.length;
    return 56 + Math.round(ratio * 14); // 56..70
  }

  // 6. Fuzzy prefix match on item token (handles 1-char typos like "mom" -> "monbray", "bulder" -> "builder")
  if (q.length >= 3 && t.length >= q.length) {
    const tPrefix = t.slice(0, q.length);
    const prefixDist = levenshtein(q, tPrefix);
    const maxPrefixDist = q.length >= 5 ? 2 : 1;
    if (prefixDist <= maxPrefixDist && tPrefix[0] === q[0]) {
      return Math.max(42, 64 - prefixDist * 14);
    }
  }

  // 7. Full-token Levenshtein fuzzy match (only for tokens of comparable length >= 3)
  if (q.length >= 3 && t.length >= 3 && Math.abs(q.length - t.length) <= 2) {
    const minLen = Math.min(q.length, t.length);
    const maxDist = minLen >= 6 ? 2 : 1;
    // For short 3-char tokens ("mom" vs "001"), require at least same starting letter or 2 matching chars
    const d = levenshtein(q, t);
    if (d <= maxDist) {
      if (minLen <= 3 && q[0] !== t[0]) return 0;
      return Math.max(38, 68 - d * 16);
    }
  }

  return 0;
}

function scoreTokensAgainstList(qEntries, itemEntries) {
  if (!qEntries.length || !itemEntries.length) {
    return { score: 0, matchedCount: 0, exactOrStemCount: 0 };
  }

  let total = 0;
  let matchedCount = 0;
  let exactOrStemCount = 0;

  for (const qe of qEntries) {
    let best = 0;
    for (const ie of itemEntries) {
      const s = scoreTokenPair(qe.t, qe.s, ie.t, ie.s);
      if (s > best) {
        best = s;
        if (best === 100) break;
      }
    }
    if (best > 0) {
      total += best;
      matchedCount += 1;
      if (best >= 90) exactOrStemCount += 1;
    }
  }

  if (matchedCount === 0) {
    return { score: 0, matchedCount: 0, exactOrStemCount: 0 };
  }

  const avg = total / qEntries.length;
  const coverage = matchedCount / qEntries.length;

  // Strongly prioritize items that match ALL query tokens over partial 1-word matches
  let coverageMultiplier;
  if (qEntries.length === 1) {
    coverageMultiplier = 1;
  } else if (matchedCount === qEntries.length) {
    coverageMultiplier = 1.45;
  } else {
    // Partial match on multi-word query: clearly lower than full matches,
    // and discard weak fuzzy-only single-token accidents
    if (avg < 24) return { score: 0, matchedCount: 0, exactOrStemCount: 0 };
    coverageMultiplier = 0.45 + 0.45 * coverage;
  }

  const score = avg * coverageMultiplier + exactOrStemCount * 6;
  return { score, matchedCount, exactOrStemCount };
}

function buildTokenEntries(tokens) {
  return tokens.map((t) => ({ t, s: spanishStem(t) }));
}

function preprocessItem(item, keys = ['name'], nameKey = 'name') {
  const nameNorm = normalizeText(item?.[nameKey] || '');
  const nameTokens = tokenize(nameNorm);

  const idNorm = normalizeText(item?.id ?? '');
  const docIdNorm = normalizeText(item?.docId ?? '');

  const combinedSet = new Set(nameTokens);
  const normParts = [];
  if (nameNorm) normParts.push(nameNorm);

  for (const k of keys) {
    if (k === nameKey) continue;
    const norm = normalizeText(item?.[k] || '');
    if (!norm) continue;
    normParts.push(norm);
    for (const tok of tokenize(norm)) {
      combinedSet.add(tok);
    }
  }

  return {
    original: item,
    nameNorm,
    combinedNorm: normParts.join(' '),
    idNorm,
    docIdNorm,
    nameEntries: buildTokenEntries(nameTokens),
    combinedEntries: buildTokenEntries(Array.from(combinedSet)),
  };
}

function scorePreprocessedItem(pre, qNorm, qEntries) {
  // Exact ID / docId match gets top priority
  if (qNorm && (pre.idNorm === qNorm || pre.docIdNorm === qNorm)) {
    return 320;
  }

  const nameRes = scoreTokensAgainstList(qEntries, pre.nameEntries);
  const combRes = scoreTokensAgainstList(qEntries, pre.combinedEntries);

  // Use the BEST score rather than summing duplicate fields (fixes grouped products beating exact matches!)
  let score = Math.max(nameRes.score * 1.15, combRes.score);
  if (score <= 0) return 0;

  // Phrase containment bonus in primary name
  if (qNorm.length >= 2 && pre.nameNorm.includes(qNorm)) {
    score += pre.nameNorm.startsWith(qNorm) ? 55 : 35;
  } else if (qNorm.length >= 2 && pre.combinedNorm.includes(qNorm)) {
    score += 20;
  }

  // Compact title preference when two items match equally well
  if (nameRes.matchedCount === qEntries.length && pre.nameEntries.length > 0) {
    const tightness = Math.min(1, qEntries.length / pre.nameEntries.length);
    score += tightness * 8;
  }

  return score;
}

/**
 * Fast boolean matcher for plain text lists (History, non-fuzzy mode in Cashier, etc.).
 * Accent-insensitive, multi-word AND matching, and Spanish gender/plural stem tolerant
 * (e.g. "mixto" matches "MIXTA", "esmaltes" matches "esmalte").
 */
export function matchesSmartQuery(haystackText, query) {
  const qNorm = normalizeText(query);
  if (!qNorm) return true;
  const hNorm = normalizeText(haystackText);
  if (!hNorm) return false;
  if (hNorm.includes(qNorm)) return true;

  const qTokens = tokenize(qNorm);
  if (!qTokens.length) return true;
  const hTokens = tokenize(hNorm);
  if (!hTokens.length) return false;
  const hStems = hTokens.map(spanishStem);

  for (const q of qTokens) {
    if (hNorm.includes(q)) continue;
    const qStem = spanishStem(q);
    let found = false;
    for (let i = 0; i < hTokens.length; i++) {
      const t = hTokens[i];
      if (t === q || t.startsWith(q)) {
        found = true;
        break;
      }
      if (q.length >= 4 && t.length >= 4 && qStem === hStems[i]) {
        found = true;
        break;
      }
      if (q.length >= 4 && t.length >= 4 && Math.abs(q.length - t.length) <= 1 && levenshtein(q, t) <= 1) {
        found = true;
        break;
      }
    }
    if (!found) return false;
  }
  return true;
}

export function smartSearch(items = [], query = '', options = {}) {
  const searcher = createSearcher(items, options);
  return searcher.search(query, options);
}

export function createSearcher(items = [], options = {}) {
  const keys = options.keys || ['name'];
  const nameKey = options.nameKey || 'name';
  const preprocessed = (Array.isArray(items) ? items : []).map((it) =>
    preprocessItem(it, keys, nameKey)
  );

  function search(query, opts = {}) {
    const maxResults = opts.maxResults !== undefined ? opts.maxResults : (options.maxResults || 50);
    const minScore = typeof opts.minScore === 'number'
      ? opts.minScore
      : (typeof options.minScore === 'number' ? options.minScore : 20);

    const qNorm = normalizeText(query);
    if (!qNorm) return [];
    const qTokens = tokenize(qNorm);
    if (!qTokens.length) return [];
    const qEntries = buildTokenEntries(qTokens);

    const results = [];
    for (const pre of preprocessed) {
      const score = scorePreprocessedItem(pre, qNorm, qEntries);
      if (score >= minScore) {
        results.push({ item: pre.original, score });
      }
    }

    results.sort((a, b) => b.score - a.score);
    return maxResults ? results.slice(0, maxResults) : results;
  }

  return { search };
}

export default smartSearch;
