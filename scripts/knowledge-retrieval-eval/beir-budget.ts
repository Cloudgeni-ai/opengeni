/**
 * The spending guard for the BEIR eval's embedding calls. Before any paid
 * call the texts are counted with the cl100k_base tokenizer (the one
 * text-embedding-3 uses) and priced; a run whose estimate would take the
 * cumulative spend past the budget is refused before it starts. Every paid
 * request is then written to a ledger file next to the cache, with the
 * provider's own token count when it reports one, so the budget holds across
 * runs.
 */
import { appendFileSync, existsSync, readFileSync } from "node:fs";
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
};

export function parseLedger(text: string): LedgerLine[] {
  return text
    .split("\n")
    .filter((line) => line.trim())
    .map((line, index) => {
      const parsed = JSON.parse(line) as Partial<LedgerLine>;
      if (typeof parsed.usd !== "number" || !(parsed.usd >= 0))
        throw new Error(`spend ledger line ${index + 1} has no amount`);
      return parsed as LedgerLine;
    });
}

export function ledgerTotal(lines: readonly LedgerLine[]): number {
  return lines.reduce((sum, line) => sum + line.usd, 0);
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

export class SpendLedger {
  constructor(readonly path: string) {}

  lines(): LedgerLine[] {
    return existsSync(this.path) ? parseLedger(readFileSync(this.path, "utf8")) : [];
  }

  total(): number {
    return ledgerTotal(this.lines());
  }

  record(line: Omit<LedgerLine, "at">): void {
    appendFileSync(this.path, `${JSON.stringify({ at: new Date().toISOString(), ...line })}\n`);
  }
}

/**
 * Paces requests to at most `perMinute` tokens in any 60 seconds (0: no
 * pacing). `reserve` waits until a request of `tokens` fits, then counts it.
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
    for (;;) {
      const now = clock.now();
      while (window.length && now - window[0]!.at >= 60_000) window.shift();
      const used = window.reduce((sum, item) => sum + item.tokens, 0);
      // A request larger than the whole limit goes alone.
      if (used + tokens <= perMinute || window.length === 0) {
        window.push({ at: now, tokens });
        return;
      }
      await clock.sleep(Math.max(50, 60_000 - (now - window[0]!.at)));
    }
  };
}
