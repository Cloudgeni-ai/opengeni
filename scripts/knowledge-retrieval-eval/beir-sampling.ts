/**
 * Deterministic sampling for the BEIR eval: which queries are asked, and for
 * Natural Questions which passages make up corpora of 100,000 to 1 million.
 * Pure, so the same seed always gives the same corpus.
 */

/** mulberry32: a small seeded generator, uniform in [0, 1). */
export function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * `count` of the ids (all of them when `count` is null or larger), chosen by
 * the seed and returned in sorted order. The same seed gives the same sample
 * on every run, and a smaller sample is part of a larger one.
 */
export function sampleIds(ids: readonly string[], count: number | null, seed: number): string[] {
  const sorted = [...ids].sort();
  if (count === null || count >= sorted.length) return sorted;
  const random = seededRandom(seed);
  const order = sorted.map((id) => ({ id, key: random() }));
  order.sort((left, right) => left.key - right.key);
  return order
    .slice(0, count)
    .map((item) => item.id)
    .sort();
}

export type NestedCorpora = {
  /** Corpus positions of the passages judged relevant to the sampled queries. */
  relevant: number[];
  /** Other positions in the order they join: corpus `size` is relevant + the first size - relevant. */
  distractors: Uint32Array;
  /** Positions in each corpus, by size. */
  positionsFor(size: number): Uint32Array;
};

/**
 * Corpora of growing size that share their passages: every one holds all
 * relevant passages, and a larger one adds distractors to a smaller one. So
 * a drop in recall from one size to the next comes from the added passages
 * alone. Positions are line numbers in the full corpus file.
 */
export function nestedCorpora(input: {
  total: number;
  relevant: readonly number[];
  sizes: readonly number[];
  seed: number;
}): NestedCorpora {
  const relevant = [...new Set(input.relevant)].sort((left, right) => left - right);
  if (relevant.some((position) => position < 0 || position >= input.total))
    throw new Error("a relevant passage lies outside the corpus");
  const largest = Math.max(...input.sizes);
  if (largest > input.total)
    throw new Error(`a corpus of ${largest} is larger than the ${input.total} passages there are`);
  if (Math.min(...input.sizes) < relevant.length)
    throw new Error(
      `the smallest corpus (${Math.min(...input.sizes)}) cannot hold the ${relevant.length} relevant passages`,
    );
  const wanted = largest - relevant.length;
  // A partial Fisher-Yates shuffle over every position that is not relevant.
  const isRelevant = new Uint8Array(input.total);
  for (const position of relevant) isRelevant[position] = 1;
  const pool = new Uint32Array(input.total - relevant.length);
  let filled = 0;
  for (let position = 0; position < input.total; position += 1)
    if (!isRelevant[position]) pool[filled++] = position;
  const random = seededRandom(input.seed);
  for (let index = 0; index < wanted; index += 1) {
    const pick = index + Math.floor(random() * (pool.length - index));
    const swap = pool[index]!;
    pool[index] = pool[pick]!;
    pool[pick] = swap;
  }
  const distractors = pool.slice(0, wanted);
  return {
    relevant,
    distractors,
    positionsFor(size: number) {
      if (size < relevant.length || size > largest)
        throw new Error(`no corpus of ${size} in this plan`);
      const positions = new Uint32Array(size);
      positions.set(relevant, 0);
      positions.set(distractors.subarray(0, size - relevant.length), relevant.length);
      return positions.sort();
    },
  };
}

/**
 * A title for a passage that has none (FiQA): its first words, up to 80
 * characters, as a person importing an untitled text would see it named.
 * Knowledge entries need a title, and it is part of what is embedded.
 */
export function titleFromText(text: string): string {
  const words = text.trim().split(/\s+/);
  let title = "";
  for (const word of words) {
    const next = title ? `${title} ${word}` : word;
    if (next.length > 80) break;
    title = next;
  }
  return title || text.trim().slice(0, 80) || "Untitled passage";
}
