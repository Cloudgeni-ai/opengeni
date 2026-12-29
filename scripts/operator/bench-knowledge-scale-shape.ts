/**
 * Pure parts of the tiered Knowledge scale benchmark
 * (bench-knowledge-scale-tiers.ts): tier sizes, the corpus shape, who can see
 * what, and the latency summaries. No database here, so the tests need none.
 */

/** Chunks as `knowledgeIndexChunks` cuts them: 1,200 characters, 160 shared. */
export const CHUNK_SIZE = 1200;
export const CHUNK_STEP = 1040;

/** Parses "100k,1m,4m" (or plain numbers) into chunk counts. */
export function parseTierSizes(value: string): number[] {
  const sizes = value.split(",").map((raw) => {
    const match = /^(\d+(?:\.\d+)?)([km]?)$/i.exec(raw.trim());
    if (!match) throw new Error(`"${raw}" is not a tier size: use a number, 100k or 1m`);
    const unit = match[2]!.toLowerCase();
    const size = Number(match[1]) * (unit === "m" ? 1_000_000 : unit === "k" ? 1_000 : 1);
    if (!Number.isInteger(size) || size < 100 || size > 50_000_000)
      throw new Error(`tier sizes are whole chunk counts from 100 to 50m, not "${raw}"`);
    return size;
  });
  if (sizes.length === 0) throw new Error("give at least one tier size");
  return sizes;
}

export type ShapeOptions = {
  /** Mean chunks of a long document; each one has from half to one and a half times this. */
  documentChunks: number;
  /** Short notes (one chunk each) per long document. */
  notesPerDocument: number;
};

export const DEFAULT_SHAPE: ShapeOptions = { documentChunks: 40, notesPerDocument: 0.5 };

export type TierShape = {
  targetChunks: number;
  documents: number;
  notes: number;
  entries: number;
  /** The documents' smallest and largest chunk counts. */
  documentChunks: { min: number; max: number };
};

/**
 * How many long documents and short notes give about `targetChunks`. With the
 * default shape, a 4-million-chunk tier is about 99,000 documents of 40
 * chunks and 49,000 notes.
 */
export function tierShape(targetChunks: number, shape: ShapeOptions = DEFAULT_SHAPE): TierShape {
  if (!Number.isInteger(shape.documentChunks) || shape.documentChunks < 2)
    throw new Error("documents need at least 2 chunks");
  if (!(shape.notesPerDocument >= 0)) throw new Error("notes per document cannot be negative");
  const min = Math.max(2, Math.round(shape.documentChunks / 2));
  const max = 2 * shape.documentChunks - min;
  const documents = Math.max(
    1,
    Math.round(targetChunks / (shape.documentChunks + shape.notesPerDocument)),
  );
  const notes = Math.round(documents * shape.notesPerDocument);
  return {
    targetChunks,
    documents,
    notes,
    entries: documents + notes,
    documentChunks: { min, max },
  };
}

/**
 * The chunk count of document `n` (1-based): spread evenly over min..max by a
 * fixed stride, so the mean is `documentChunks` and the SQL seed can compute
 * the same number. Notes always have one chunk.
 */
export function documentChunkCount(n: number, shape: TierShape): number {
  const span = shape.documentChunks.max - shape.documentChunks.min + 1;
  return shape.documentChunks.min + ((n * 7919) % span);
}

/** Spreads consecutive entries (documents, then notes) over the topics. */
export const TOPIC_STRIDE = 40_503;

function gcd(a: number, b: number): number {
  while (b) [a, b] = [b, a % b];
  return a;
}

/**
 * The stride the seed multiplies an entry's number by to pick its topic: the
 * first number from `TOPIC_STRIDE` up that shares no factor with `topics`, so
 * any `topics` consecutive entries cover every topic once. 40,503 is 3 x 23 x
 * 587: a topic count with one of those factors (300, 3, 69) gets the next
 * coprime number, every other count keeps 40,503.
 */
export function topicStride(topics: number): number {
  if (!Number.isInteger(topics) || topics < 1)
    throw new Error("topics must be a whole number above 0");
  let stride = TOPIC_STRIDE;
  while (gcd(stride, topics) !== 1) stride += 1;
  return stride;
}

/** The seed's SQL for the topic of the entry numbered by `column`; `topicOf` in SQL. */
export function topicExpression(column: string, topics: number): string {
  return `((${column}::bigint * ${topicStride(topics)}) % ${topics})::int`;
}

/** The topic of entry `n` (1-based), as the SQL seed computes it. */
export function topicOf(n: number, topics: number): number {
  return Number((BigInt(n) * BigInt(topicStride(topics))) % BigInt(topics));
}

/** Characters of content that cut into exactly `chunks` chunks. */
export function contentLengthForChunks(chunks: number): number {
  return chunks <= 1 ? 700 : CHUNK_STEP * (chunks - 1) + CHUNK_SIZE - 100;
}

/** Chunks `knowledgeIndexChunks` cuts from content of this length. */
export function chunksForContentLength(length: number): number {
  if (length <= CHUNK_SIZE) return 1;
  return Math.ceil((length - CHUNK_SIZE) / CHUNK_STEP) + 1;
}

/**
 * Where the entries live. Every tier is one organization: a share of its
 * entries is organization-wide, the rest is split over workspaces of very
 * different sizes, and one workspace holds nothing. A reader in a workspace
 * sees that workspace's entries plus the organization's, so the readers below
 * see from 100% down to the organization share alone, without reseeding.
 */
export type VisibilityLayout = {
  organizationShare: number;
  workspaces: { name: string; share: number }[];
};

export const DEFAULT_LAYOUT: VisibilityLayout = {
  organizationShare: 0.1,
  workspaces: [
    { name: "large", share: 0.6 },
    { name: "medium", share: 0.2 },
    { name: "small", share: 0.09 },
    { name: "tiny", share: 0.01 },
    { name: "empty", share: 0 },
  ],
};

/** A single workspace holding every entry: the shape of the earlier benchmark. */
export const SINGLE_WORKSPACE_LAYOUT: VisibilityLayout = {
  organizationShare: 0,
  workspaces: [{ name: "all", share: 1 }],
};

export function validateLayout(layout: VisibilityLayout): void {
  const total =
    layout.organizationShare +
    layout.workspaces.reduce((sum, workspace) => sum + workspace.share, 0);
  if (Math.abs(total - 1) > 1e-9) throw new Error(`layout shares add up to ${total}, not 1`);
  if (layout.workspaces.length === 0) throw new Error("a layout needs at least one workspace");
  if (layout.organizationShare < 0 || layout.workspaces.some((workspace) => workspace.share < 0))
    throw new Error("layout shares cannot be negative");
}

/**
 * Cumulative bounds per scope over a fraction in [0, 1): the organization
 * first, then each workspace in order. The seed assigns entry n to the scope
 * whose bounds hold `layoutFraction(n)`.
 */
export function layoutBounds(
  layout: VisibilityLayout,
): { scope: "organization" | number; from: number; to: number }[] {
  validateLayout(layout);
  const bounds: { scope: "organization" | number; from: number; to: number }[] = [];
  let at = 0;
  if (layout.organizationShare > 0) {
    bounds.push({ scope: "organization", from: 0, to: layout.organizationShare });
    at = layout.organizationShare;
  }
  layout.workspaces.forEach((workspace, index) => {
    if (workspace.share > 0) bounds.push({ scope: index, from: at, to: at + workspace.share });
    at += workspace.share;
  });
  bounds.at(-1)!.to = 1;
  return bounds;
}

/**
 * A fraction in [0, 1) for entry n, spread so that long documents and notes
 * land in every scope in proportion (a multiplicative hash, the same in SQL:
 * `((n * 2654435761) % 4294967296) / 4294967296.0`).
 */
export function layoutFraction(n: number): number {
  return Number((BigInt(n) * 2654435761n) % 4294967296n) / 4294967296;
}

/** The share of all entries a reader in each workspace can see. */
export function visibleShares(layout: VisibilityLayout): { name: string; visibleShare: number }[] {
  validateLayout(layout);
  return layout.workspaces.map((workspace) => ({
    name: workspace.name,
    visibleShare: workspace.share + layout.organizationShare,
  }));
}

/**
 * The readers to time, in layout order, and the reader whose searches run
 * concurrently. The concurrency reader must be one of the timed readers: its
 * single-search p50 decides whether a mode's concurrency run is worth doing,
 * so a reader left out of `--readers` would have no p50 to decide by. Default:
 * the first timed reader.
 */
export function pickReaders(
  layoutNames: readonly string[],
  readers: readonly string[] | null,
  concurrencyReader: string | null,
): { readers: string[]; concurrencyReader: string } {
  for (const name of [...(readers ?? []), ...(concurrencyReader ? [concurrencyReader] : [])])
    if (!layoutNames.includes(name))
      throw new Error(`no reader "${name}" in this layout: ${layoutNames.join(", ")}`);
  const timed = layoutNames.filter((name) => !readers || readers.includes(name));
  if (!timed.length) throw new Error("--readers names no reader");
  if (concurrencyReader && !timed.includes(concurrencyReader))
    throw new Error(
      `--concurrency-reader ${concurrencyReader} is not among --readers (${timed.join(", ")}): add it, so its single-search p50 is measured, or pick one of them`,
    );
  return { readers: timed, concurrencyReader: concurrencyReader ?? timed[0]! };
}

export type LatencySummary = {
  samples: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  minMs: number;
  maxMs: number;
  meanMs: number;
};

/** Nearest-rank percentile of an ascending list. */
export function percentile(sorted: readonly number[], share: number): number {
  if (sorted.length === 0) throw new Error("no samples");
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(share * sorted.length) - 1))]!;
}

export function summarizeLatencies(times: readonly number[]): LatencySummary {
  const sorted = [...times].sort((left, right) => left - right);
  const round = (value: number) => Number(value.toFixed(1));
  return {
    samples: sorted.length,
    p50Ms: round(percentile(sorted, 0.5)),
    p95Ms: round(percentile(sorted, 0.95)),
    p99Ms: round(percentile(sorted, 0.99)),
    minMs: round(sorted[0]!),
    maxMs: round(sorted.at(-1)!),
    meanMs: round(sorted.reduce((sum, value) => sum + value, 0) / sorted.length),
  };
}

/** Searches per second over a run of `completed` searches in `elapsedMs`. */
export function throughput(completed: number, elapsedMs: number): number {
  return elapsedMs <= 0 ? 0 : Number(((completed * 1_000) / elapsedMs).toFixed(2));
}

/**
 * Whether to keep sampling one cell: until `samples` are taken, but stop
 * early once the cell's time budget is spent (keeping at least `minimum`),
 * and at once after a timed-out search, since every later one would time out
 * as well and cost the whole timeout.
 */
export function keepSampling(input: {
  taken: number;
  samples: number;
  minimum: number;
  spentMs: number;
  budgetMs: number;
  timedOut: boolean;
}): boolean {
  if (input.timedOut) return false;
  if (input.taken >= input.samples) return false;
  if (input.taken < input.minimum) return true;
  return input.spentMs < input.budgetMs;
}
