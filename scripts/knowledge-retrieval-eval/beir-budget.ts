/**
 * The spending guard for the BEIR eval's embedding calls. Before any paid
 * call the texts are counted with the cl100k_base tokenizer (the one
 * text-embedding-3 uses) and priced; a run whose estimate would take the
 * cumulative spend past the budget is refused before it starts. Every paid
 * request is then written to a ledger file next to the cache, with the
 * provider's own token count when it reports one, so the budget holds across
 * runs. One ledger serves every model under a cache root, so a paid fill
 * holds the ledger's lock from its budget check to its last record.
 */
import {
  closeSync,
  existsSync,
  fsyncSync,
  openSync,
  readFileSync,
  readSync,
  statSync,
  writeSync,
} from "node:fs";
import { exclusiveLock, type HeldLock } from "./beir-lock";
import { countTokens } from "gpt-tokenizer/encoding/cl100k_base";

/** US dollars per million input tokens (OpenAI list prices; Azure OpenAI charges the same). */
export const EMBEDDING_PRICES_PER_MILLION: Readonly<Record<string, number>> = {
  "text-embedding-3-large": 0.13,
  "text-embedding-3-small": 0.02,
  "text-embedding-ada-002": 0.1,
};

export const DEFAULT_BUDGET_USD = 25;

export function pricePerMillion(model: string, override?: number): number {
  if (override !== undefined) {
    if (!(override >= 0)) throw new Error("a price per million tokens cannot be negative");
    return override;
  }
  const price = EMBEDDING_PRICES_PER_MILLION[model];
  if (price === undefined)
    throw new Error(
      `No known price for embedding model "${model}". Give one with --price-per-million so the budget can be checked.`,
    );
  return price;
}

export function tokensOf(text: string): number {
  return countTokens(text);
}

export function costUsd(tokens: number, perMillion: number): number {
  return (tokens / 1_000_000) * perMillion;
}

/**
 * The tokens to record for one paid request, from the provider's usage reports
 * (one per provider call; `null` when a response carried no count) and this
 * guard's estimate. All counts known: their sum, as the provider counted. Any
 * count missing (or no report at all): the larger of the known part and the
 * estimate, so a missing count never records less than the request was
 * expected to cost and the budget is never undercounted.
 */
export function countedTokens(
  reports: readonly (number | null)[],
  estimateTokens: number,
): { tokens: number; counted: LedgerLine["counted"] } {
  const known = reports.reduce<number>((sum, value) => sum + (value ?? 0), 0);
  if (reports.length > 0 && reports.every((value) => value !== null))
    return { tokens: known, counted: "provider" };
  return { tokens: Math.max(known, estimateTokens), counted: "estimate" };
}

export type LedgerLine = {
  at: string;
  model: string;
  tokens: number;
  /** Whether `tokens` is the provider's count or this guard's estimate. */
  counted: "provider" | "estimate";
  usd: number;
  note: string;
  /**
   * Written before a request is sent, at its estimate. It counts until a line
   * that `settles` it replaces it, so a run killed mid-request still counts.
   */
  hold?: string;
  /** The hold this line replaces: what the request cost, once known. */
  settles?: string;
};

/**
 * The ledger's lines. A line that is not a whole record (a write cut off by
 * a crash) is an error naming it: its amount is unknown, and skipping it
 * would undercount.
 */
export function parseLedger(text: string): LedgerLine[] {
  return text.split("\n").flatMap((line, index) => {
    if (!line.trim()) return [];
    let parsed: Partial<LedgerLine>;
    try {
      parsed = JSON.parse(line) as Partial<LedgerLine>;
    } catch {
      throw new Error(
        `spend ledger line ${index + 1} is not a whole record (a write cut off?); give it the amount that request cost, or remove it, by hand`,
      );
    }
    if (typeof parsed.usd !== "number" || !(parsed.usd >= 0))
      throw new Error(`spend ledger line ${index + 1} has no amount`);
    return [parsed as LedgerLine];
  });
}

/** The ledger's spend: every line, except a hold that a later line settles. */
export function ledgerTotal(lines: readonly LedgerLine[]): number {
  const settled = new Set(lines.flatMap((line) => (line.settles ? [line.settles] : [])));
  return lines.reduce((sum, line) => sum + (line.hold && settled.has(line.hold) ? 0 : line.usd), 0);
}

export type BudgetDecision = {
  allowed: boolean;
  spentUsd: number;
  estimateUsd: number;
  budgetUsd: number;
  message: string;
};

export function checkBudget(input: {
  spentUsd: number;
  estimateUsd: number;
  budgetUsd: number;
}): BudgetDecision {
  const after = input.spentUsd + input.estimateUsd;
  const allowed = after <= input.budgetUsd + 1e-9;
  const money = (value: number) => `$${value.toFixed(2)}`;
  return {
    ...input,
    allowed,
    message: allowed
      ? `Estimated ${money(input.estimateUsd)}; spent so far ${money(input.spentUsd)}; after this run ${money(after)} of the ${money(input.budgetUsd)} budget.`
      : `Refused: estimated ${money(input.estimateUsd)} on top of ${money(input.spentUsd)} already spent would reach ${money(after)}, over the ${money(input.budgetUsd)} budget.`,
  };
}

/**
 * A run refused before it sent anything, for a reason the operator can fix:
 * the command line prints its message alone, without a stack trace.
 */
export class RunRefused extends Error {
  override name = "RunRefused";
}

export class SpendLedger {
  constructor(readonly path: string) {}

  lines(): LedgerLine[] {
    return existsSync(this.path) ? parseLedger(readFileSync(this.path, "utf8")) : [];
  }

  total(): number {
    return ledgerTotal(this.lines());
  }

  /**
   * Takes the lock every paid fill holds from its budget check to its last
   * record, or fails at once when another run holds it.
   */
  lockSpending(): HeldLock {
    return exclusiveLock(
      `${this.path}.lock.sqlite`,
      `Another run is making paid embedding calls against the spend ledger ${this.path}. Wait for it to finish: both would count the same remaining budget.`,
    );
  }

  record(line: Omit<LedgerLine, "at">): void {
    const record = `${JSON.stringify({ at: new Date().toISOString(), ...line })}\n`;
    // Never append onto a line a crash cut off: it stays its own (refused) line.
    const text = endsMidLine(this.path) ? `\n${record}` : record;
    // Synced before the vectors are cached: a billed request is never lost to a crash.
    const descriptor = openSync(this.path, "a");
    try {
      writeSync(descriptor, text);
      fsyncSync(descriptor);
    } finally {
      closeSync(descriptor);
    }
  }
}

/** One request's hold on the budget. */
export type Hold = {
  /**
   * Records what the request cost: the provider's counts, or the estimate when
   * it answered (or may have) without one. A refused request that reported
   * nothing cost nothing. Returns the dollars.
   */
  settle: (reports: readonly (number | null)[], answered: "yes" | "maybe" | "no") => number;
};

/**
 * The budget of one paid fill, held under the ledger's lock. Every request
 * takes a hold before it is sent: refused when the spend so far plus every
 * open hold plus its estimate would cross the budget, else written to the
 * ledger at its estimate. The provider's count replaces the estimate when
 * the request settles. A request can only cross the budget by costing more
 * than its estimate, and the next hold counts that.
 */
export class SpendGuard {
  private committed: number;

  constructor(
    private readonly ledger: SpendLedger,
    private readonly terms: {
      budgetUsd: number;
      pricePerMillion: number;
      model: string;
      note: string;
    },
  ) {
    this.committed = ledger.total();
  }

  /** Spent so far plus every open hold, in dollars. */
  get committedUsd(): number {
    return this.committed;
  }

  hold(estimateTokens: number): Hold {
    const { budgetUsd, pricePerMillion: price, model, note } = this.terms;
    const estimateUsd = costUsd(estimateTokens, price);
    const decision = checkBudget({ spentUsd: this.committed, estimateUsd, budgetUsd });
    if (!decision.allowed) throw new Error(decision.message);
    const id = crypto.randomUUID();
    this.ledger.record({
      model,
      tokens: estimateTokens,
      counted: "estimate",
      usd: estimateUsd,
      note,
      hold: id,
    });
    this.committed += estimateUsd;
    let settled = false;
    return {
      settle: (reports, answered) => {
        if (settled) throw new Error("a hold settles once");
        settled = true;
        const counted =
          reports.length === 0 && answered === "no"
            ? { tokens: 0, counted: "provider" as const }
            : countedTokens(reports, estimateTokens);
        const usd = costUsd(counted.tokens, price);
        // Counted before the write: if the write fails, this run still stops short.
        this.committed += usd - estimateUsd;
        this.ledger.record({
          model,
          tokens: counted.tokens,
          counted: counted.counted,
          usd,
          note,
          settles: id,
        });
        return usd;
      },
    };
  }
}

function endsMidLine(path: string): boolean {
  if (!existsSync(path)) return false;
  const size = statSync(path).size;
  if (size === 0) return false;
  const descriptor = openSync(path, "r");
  try {
    const last = new Uint8Array(1);
    readSync(descriptor, last, 0, 1, size - 1);
    return last[0] !== 0x0a;
  } finally {
    closeSync(descriptor);
  }
}

/**
 * Paces requests to at most `perMinute` tokens in any 60 seconds (0: no
 * pacing). `reserve` waits until a request of `tokens` fits, then counts it.
 * A request larger than the whole limit never fits: it is refused, not sent
 * (packBatches keeps every batch within the limit).
 */
export function tokenPacer(
  perMinute: number,
  clock: { now: () => number; sleep: (ms: number) => Promise<unknown> } = {
    now: () => performance.now(),
    sleep: (ms) => Bun.sleep(ms),
  },
) {
  const window: { at: number; tokens: number }[] = [];
  return async function reserve(tokens: number): Promise<void> {
    if (perMinute <= 0) return;
    if (tokens > perMinute)
      throw new Error(
        `a request of about ${tokens} tokens is over the limit of ${perMinute} tokens per minute`,
      );
    for (;;) {
      const now = clock.now();
      while (window.length && now - window[0]!.at >= 60_000) window.shift();
      const used = window.reduce((sum, item) => sum + item.tokens, 0);
      if (used + tokens <= perMinute) {
        window.push({ at: now, tokens });
        return;
      }
      await clock.sleep(Math.max(50, 60_000 - (now - window[0]!.at)));
    }
  };
}
