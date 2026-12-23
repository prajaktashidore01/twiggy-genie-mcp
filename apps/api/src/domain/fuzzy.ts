// Fuzzy vector search for dish words. Indian dish names have many spellings (biriyani,
// briyani, biryani) and people make typos (panner). Each word becomes a vector of its
// character trigrams, and a query word that isn't on any menu is matched to the menu word
// whose vector is closest by cosine similarity, if it is also within one or two typing edits.
// No model and no network: the vectors are built from the menu itself, so it works the same
// in tests, locally and on Render.
//
// It only rewrites the words of the query. The diet, allergy, price, spice and time filters
// still run on every dish afterwards, so a fuzzy match can never surface a dish the user
// isn't allowed to have.

export type Vector = Map<string, number>;

// Below this, matches are noise ("pasta" vs "pav" is 0.41, "burger" vs "butter" 0.43).
// Real spelling variants score from 0.50 ("briyani") to 0.82 ("brownies").
export const MIN_SIMILARITY = 0.5;
const MIN_WORD_LENGTH = 4;

const cache = new Map<string, Vector>();

export function trigramVector(word: string): Vector {
  const hit = cache.get(word);
  if (hit) return hit;
  // Padding gives the start and end of the word their own trigrams, so "dosa" and "dosai"
  // share "  d", " do", "dos", "osa" and differ only at the end.
  const padded = `  ${word} `;
  const vector: Vector = new Map();
  for (let i = 0; i + 3 <= padded.length; i++) {
    const gram = padded.slice(i, i + 3);
    vector.set(gram, (vector.get(gram) ?? 0) + 1);
  }
  if (cache.size > 20_000) cache.clear();
  cache.set(word, vector);
  return vector;
}

export function cosine(a: Vector, b: Vector): number {
  let dot = 0;
  for (const [gram, count] of a) dot += count * (b.get(gram) ?? 0);
  if (!dot) return 0;
  let na = 0;
  let nb = 0;
  for (const count of a.values()) na += count * count;
  for (const count of b.values()) nb += count * count;
  return dot / Math.sqrt(na * nb);
}

export function words(text: string): string[] {
  return text.toLowerCase().split(/[^a-z]+/).filter((w) => w.length > 1);
}

// Edits (insert, delete, substitute, swap two neighbours) between two words. Vector
// similarity ranks the candidates; this stops "false friends" that share trigrams but are
// different foods ("soup" vs "south", "curd" vs "curry", "manchow" vs "manchurian").
export function editDistance(a: string, b: string): number {
  const d: number[][] = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 0; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
    }
  }
  return d[a.length][b.length];
}

/** Spelling variants are one letter off in short words, at most two in longer ones. */
export function maxEdits(word: string): number {
  return word.length <= 5 ? 1 : 2;
}

export interface Correction {
  you_typed: string;
  searched_for: string;
  similarity: number;
}

/**
 * For each query word that appears nowhere in the menu text, find the closest menu word.
 * Returns the rewritten words and what was changed. Words already on a menu, short words,
 * and words with no close match are left as they are.
 */
export function correctWords(queryWords: string[], vocabulary: Iterable<string>, menuText: string): { words: string[]; corrections: Correction[] } {
  const vocab = [...new Set(vocabulary)].filter((w) => w.length >= 3);
  const corrections: Correction[] = [];
  const out = queryWords.map((word) => {
    if (word.length < MIN_WORD_LENGTH || !/^[a-z]+$/.test(word) || new RegExp(`\\b${word}`).test(menuText)) return word;
    const target = trigramVector(word);
    let best = "";
    let bestScore = 0;
    for (const candidate of vocab) {
      if (Math.abs(candidate.length - word.length) > maxEdits(word)) continue;
      const score = cosine(target, trigramVector(candidate));
      if (score < MIN_SIMILARITY - 1e-9 || editDistance(word, candidate) > maxEdits(word)) continue;
      if (score > bestScore || (score === bestScore && candidate < best)) {
        best = candidate;
        bestScore = score;
      }
    }
    if (!best) return word;
    corrections.push({ you_typed: word, searched_for: best, similarity: Math.round(bestScore * 100) / 100 });
    return best;
  });
  return { words: out, corrections };
}
