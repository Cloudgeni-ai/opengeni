import * as primitives from "./primitives";
import { defineSchema } from "./define-schema";
import { ModelProcessingGeography } from "./model-residency";
// Deliberately exported only from @opengeni/contracts/insights-usage. Importing
// these schemas must not pull in the root contracts index or its browser graph.
import { z } from "zod";

const SafeCount = /* @__PURE__ */ defineSchema(() =>
  primitives.nonnegativeInteger.max(Number.MAX_SAFE_INTEGER),
);
const UtcDateTime = /* @__PURE__ */ defineSchema(() => primitives.dateTime);
const Identifier = /* @__PURE__ */ defineSchema(() => primitives.uuid);
const OpaqueKey = /* @__PURE__ */ defineSchema(() => primitives.nonEmptyString);

/**
 * Calendar ranges start at a UTC day, month or year boundary. `1h`, `3h` and
 * `24h` are rolling: the current 5-minute (or hour, for `24h`) bucket plus the
 * ones before it. `custom` pairs with `from`/`to`.
 */
export const InsightsUsageRange = /* @__PURE__ */ defineSchema(() =>
  z.enum(["today", "week", "month", "30d", "90d", "ytd", "custom", "1h", "3h", "24h"]),
);
export type InsightsUsageRange = z.infer<typeof InsightsUsageRange>;

/** Chart granularity, chosen by the server from the range; never requested. */
export const InsightsUsageBucket = /* @__PURE__ */ defineSchema(() =>
  z.enum(["hour", "day", "five_minutes"]),
);
export type InsightsUsageBucket = z.infer<typeof InsightsUsageBucket>;

const SITE_USAGE_RANGES = [
  "today",
  "week",
  "month",
  "30d",
  "90d",
  "ytd",
  "1h",
  "3h",
  "24h",
] as const;

/** Aggregate Site accounting only: no viewer, session, turn or prompt identities. */
export const InsightsSiteUsageQuery = /* @__PURE__ */ defineSchema(() =>
  z.object({ range: z.enum(SITE_USAGE_RANGES).default("month") }).strict(),
);
export type InsightsSiteUsageQuery = z.infer<typeof InsightsSiteUsageQuery>;
export const InsightsSiteUsageRow = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      siteId: Identifier.nullable(),
      title: primitives.string,
      kind: z.enum(["site", "restricted", "other"]),
      calls: SafeCount,
      pricedCalls: SafeCount,
      /** Settled negative model-usage ledger entries, not a provider price. */
      chargedMicros: SafeCount,
      /** Recorded API-equivalent estimates across all payment paths. */
      apiEquivalentMicros: SafeCount,
      subscriptionApiEquivalentMicros: SafeCount,
      ownKeyApiEquivalentMicros: SafeCount,
    })
    .strict(),
);
export type InsightsSiteUsageRow = z.infer<typeof InsightsSiteUsageRow>;
export const InsightsSiteUsageResponse = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      workspaceId: Identifier,
      range: InsightsSiteUsageQuery.shape.range,
      windowStart: UtcDateTime,
      windowEnd: UtcDateTime,
      rows: z.array(InsightsSiteUsageRow).max(201),
    })
    .strict(),
);
export type InsightsSiteUsageResponse = z.infer<typeof InsightsSiteUsageResponse>;

export const InsightsUsageGroupBy = /* @__PURE__ */ defineSchema(() =>
  z.enum([
    "model",
    "provider",
    "payer",
    "plan",
    "workspace",
    "project",
    "session",
    "rootSession",
    "person",
    "schedule",
    "source",
    /** The agent each chat was started for; a worker's usage counts toward its root chat's agent. */
    "agent",
  ]),
);
export type InsightsUsageGroupBy = z.infer<typeof InsightsUsageGroupBy>;

/** Recorded entry surface only; API includes SDK/embed. Missing provenance is other. */
export const InsightsUsageSource = /* @__PURE__ */ defineSchema(() =>
  z.enum(["web", "api", "slack", "schedule", "agent", "other"]),
);
export type InsightsUsageSource = z.infer<typeof InsightsUsageSource>;

/** Map stored turn provenance into the Insights vocabulary. */
const INSIGHTS_USAGE_SOURCE_SURFACES = {
  web: "web",
  api_key: "api",
  embedded: "api",
  mcp: "api",
  slack: "slack",
  scheduled: "schedule",
  automation: "schedule",
  agent: "agent",
} as const satisfies Record<string, InsightsUsageSource>;

export function classifyInsightsUsageSource(
  surface: string | null | undefined,
  isScheduled: boolean,
): InsightsUsageSource {
  if (isScheduled) return "schedule";
  if (surface && Object.hasOwn(INSIGHTS_USAGE_SOURCE_SURFACES, surface)) {
    return INSIGHTS_USAGE_SOURCE_SURFACES[surface as keyof typeof INSIGHTS_USAGE_SOURCE_SURFACES];
  }
  return "other";
}

const UtcDay = /* @__PURE__ */ defineSchema(() =>
  primitives.string.regex(/^\d{4}-\d{2}-\d{2}$/).refine((value) => {
    const instant = Date.parse(`${value}T00:00:00Z`);
    return (
      !value.startsWith("0000-") &&
      Number.isFinite(instant) &&
      new Date(instant).toISOString().slice(0, 10) === value
    );
  }, "Expected a real UTC calendar date in years 0001 through 9999 (YYYY-MM-DD)"),
);
const CustomUtcDateTime = /* @__PURE__ */ defineSchema(() =>
  UtcDateTime.refine(
    (value) => !value.startsWith("0000-"),
    "Custom UTC boundaries must use years 0001 through 9999",
  ),
);
const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const FIVE_MINUTES_MS = 300_000;
const CUSTOM_MAX_DAYS = 370;

/** A custom boundary at minute or finer precision, always in UTC (`Z`). */
const UtcInstant = /* @__PURE__ */ defineSchema(() =>
  primitives.string
    .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?Z$/)
    .refine((value) => {
      const instant = Date.parse(value);
      if (!Number.isFinite(instant)) return false;
      // Reject normalized impossible values such as 24:00 or February 30.
      const canonical = new Date(instant).toISOString();
      return canonical.slice(0, 16) === value.slice(0, 16);
    }, "Expected a real UTC instant (YYYY-MM-DDTHH:MM[:SS[.sss]]Z)"),
);

/**
 * The chart bucket for a range: 5 minutes up to three hours, hours up to two
 * days, and days beyond that. `today` is hourly however far it has run.
 */
export function insightsUsageBucket(
  range: InsightsUsageRange,
  spanMs: number,
): InsightsUsageBucket {
  switch (range) {
    case "1h":
    case "3h":
      return "five_minutes";
    case "today":
    case "24h":
      return "hour";
    case "custom":
      return spanMs <= 3 * HOUR_MS ? "five_minutes" : spanMs <= 2 * DAY_MS ? "hour" : "day";
    default:
      return "day";
  }
}

function customBounds(from: string, to: string): { start: number; end: number } | undefined {
  if (UtcDay.safeParse(from).success && UtcDay.safeParse(to).success) {
    // Whole UTC days, `to` inclusive.
    return { start: Date.parse(`${from}T00:00:00Z`), end: Date.parse(`${to}T00:00:00Z`) + DAY_MS };
  }
  if (UtcInstant.safeParse(from).success && UtcInstant.safeParse(to).success) {
    // Exact instants, `to` exclusive.
    return { start: Date.parse(from), end: Date.parse(to) };
  }
  return undefined;
}

function customWindow(from: string, to: string) {
  const bounds = customBounds(from, to);
  if (bounds === undefined) return undefined;
  const { start, end } = bounds;
  if (start >= end || end - start > CUSTOM_MAX_DAYS * DAY_MS) return undefined;
  const priorStart = start - (end - start);
  const windows = {
    windowStart: new Date(start).toISOString(),
    windowEnd: new Date(end).toISOString(),
    priorWindowStart: new Date(priorStart).toISOString(),
    priorWindowEnd: new Date(start).toISOString(),
  };
  // Four-digit AD years must also represent the prior and exclusive end.
  // PostgreSQL has no year zero even though ISO/Zod datetime permits it.
  if (!Object.values(windows).every((value) => CustomUtcDateTime.safeParse(value).success))
    return undefined;
  return { ...windows, bucket: insightsUsageBucket("custom", end - start) };
}

const CustomDates = /* @__PURE__ */ defineSchema(() =>
  z
    .object({ from: z.union([UtcDay, UtcInstant]), to: z.union([UtcDay, UtcInstant]) })
    .strict()
    .refine(
      (value) => customWindow(value.from, value.to) !== undefined,
      "Custom bounds must both be UTC days or both UTC instants, be ordered, span at most 370 days and have representable current/prior windows",
    ),
);

/**
 * Both bounds are UTC days (`to` inclusive) or both are UTC instants (`to`
 * exclusive). At most 370 days, with an equally long immediate prior.
 */
export function resolveInsightsUsageCustomWindow(dates: { from: string; to: string }) {
  const parsed = CustomDates.parse(dates);
  return customWindow(parsed.from, parsed.to)!;
}

function floorTo(instant: number, step: number): number {
  return Math.floor(instant / step) * step;
}

/**
 * The current and prior windows for a selection. Rolling and calendar ranges
 * end at `now`; the prior window is equally long and ends where this one starts.
 */
export function resolveInsightsUsageWindow(
  selection: { range: InsightsUsageRange; from?: string | undefined; to?: string | undefined },
  now: Date,
): { since: Date; until: Date; priorSince: Date; priorUntil: Date; bucket: InsightsUsageBucket } {
  if (!Number.isFinite(now.getTime())) throw new Error("Invalid Insights clock");
  if (selection.range === "custom") {
    if (selection.from === undefined || selection.to === undefined)
      throw new Error("Custom Insights range requires from and to");
    const window = resolveInsightsUsageCustomWindow({ from: selection.from, to: selection.to });
    return {
      since: new Date(window.windowStart),
      until: new Date(window.windowEnd),
      priorSince: new Date(window.priorWindowStart),
      priorUntil: new Date(window.priorWindowEnd),
      bucket: window.bucket,
    };
  }
  const instant = now.getTime();
  let since: Date;
  switch (selection.range) {
    case "1h":
      since = new Date(floorTo(instant, FIVE_MINUTES_MS) - 11 * FIVE_MINUTES_MS);
      break;
    case "3h":
      since = new Date(floorTo(instant, FIVE_MINUTES_MS) - 35 * FIVE_MINUTES_MS);
      break;
    case "24h":
      since = new Date(floorTo(instant, HOUR_MS) - 23 * HOUR_MS);
      break;
    default: {
      since = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
      if (selection.range === "week") since.setUTCDate(since.getUTCDate() - 6);
      if (selection.range === "30d") since.setUTCDate(since.getUTCDate() - 29);
      if (selection.range === "90d") since.setUTCDate(since.getUTCDate() - 89);
      if (selection.range === "month") since.setUTCDate(1);
      if (selection.range === "ytd") since.setUTCMonth(0, 1);
    }
  }
  const until = new Date(instant);
  const duration = until.getTime() - since.getTime();
  return {
    since,
    until,
    priorSince: new Date(since.getTime() - duration),
    priorUntil: new Date(since),
    bucket: insightsUsageBucket(selection.range, duration),
  };
}

function validateWindowQuery(
  value: { range: InsightsUsageRange; from?: string | undefined; to?: string | undefined },
  context: z.RefinementCtx,
) {
  if (value.range === "custom") {
    if (value.from === undefined || value.to === undefined) {
      context.addIssue({
        code: "custom",
        path: [value.from === undefined ? "from" : "to"],
        message: "Custom range requires both from and to",
      });
    } else if (customWindow(value.from, value.to) === undefined) {
      context.addIssue({
        code: "custom",
        path: ["to"],
        message:
          "Custom bounds must both be UTC days or both UTC instants, be ordered, span at most 370 days and have representable current/prior windows",
      });
    }
  } else if (value.from !== undefined || value.to !== undefined) {
    context.addIssue({
      code: "custom",
      path: ["range"],
      message: "from/to are only valid with range=custom",
    });
  }
}

// Literal union avoids replacing existing, structurally identical named enum
// fingerprints in the additive public-API inventory.
export const InsightsUsagePayer = /* @__PURE__ */ defineSchema(() =>
  z.union([z.literal("opengeni_credits"), z.literal("subscription"), z.literal("own_key")]),
);
export type InsightsUsagePayer = z.infer<typeof InsightsUsagePayer>;

/** Split at the FIRST slash: model IDs themselves may contain slashes. */
export const InsightsUsageModelKey = /* @__PURE__ */ defineSchema(() =>
  primitives.string.regex(/^[^/\s]+\/\S+$/),
);
export type InsightsUsageModelKey = z.infer<typeof InsightsUsageModelKey>;

function repeated<T extends z.ZodType>(item: T) {
  return z
    .union([primitives.string, z.array(primitives.string).min(1)])
    .transform((value, context) => {
      const entries = (Array.isArray(value) ? value : [value]).flatMap((part) =>
        part.split(",").map((entry) => entry.trim()),
      );
      const parsed = z.array(item).min(1).safeParse(entries);
      if (!parsed.success) {
        for (const issue of parsed.error.issues) {
          context.addIssue({ code: "custom", path: issue.path, message: issue.message });
        }
        return z.NEVER;
      }
      return parsed.data;
    })
    .optional();
}

function queryLimit(max: number) {
  return z
    .union([z.number(), primitives.string.regex(/^\d+$/).transform(Number)])
    .pipe(SafeCount.min(1).max(max))
    .default(50);
}

const QueryBoolean = /* @__PURE__ */ defineSchema(() =>
  z
    .union([primitives.boolean, z.enum(["true", "false"])])
    .transform((value) => value === true || value === "true"),
);

// Repeated, comma-separated, and mixed values: AND across fields, OR within a
// field. Empty segments are rejected, never silently widened to all records.
const Filters = {
  range: InsightsUsageRange.default("week"),
  /** With range=custom: a UTC day (YYYY-MM-DD, inclusive) or a UTC instant. */
  from: z.union([UtcDay, UtcInstant]).optional(),
  /** With range=custom: a UTC day (inclusive) or a UTC instant (exclusive), same form as from. */
  to: z.union([UtcDay, UtcInstant]).optional(),
  /** At workspace scope this intersects the path workspace; it never expands scope. */
  workspaceId: repeated(Identifier),
  provider: repeated(OpaqueKey),
  model: repeated(InsightsUsageModelKey),
  payer: repeated(InsightsUsagePayer),
  /** Recorded opaque plan key; missing historical snapshots use unknown, not today's plan. */
  plan: repeated(OpaqueKey),
  source: repeated(InsightsUsageSource),
  projectId: repeated(z.union([Identifier, z.literal("unfiled")])),
  /** Authorized owner/member facet key, not a hidden causal initiator. */
  person: repeated(OpaqueKey),
  /** Leaf session and root chat selectors are deliberately separate. */
  sessionId: repeated(Identifier),
  rootSessionId: repeated(Identifier),
  scheduleId: repeated(Identifier),
};

export const WorkspaceInsightsUsageQuery = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      ...Filters,
      /** The agent a chat was started for, by its root chat; matches only usage the caller may see. */
      agentId: repeated(Identifier),
      groupBy: InsightsUsageGroupBy.default("model"),
      seriesGroups: QueryBoolean.optional(),
      limit: queryLimit(200),
    })
    .strict()
    .superRefine(validateWindowQuery),
);
export type WorkspaceInsightsUsageQuery = z.infer<typeof WorkspaceInsightsUsageQuery>;
export type WorkspaceInsightsUsageQueryInput = z.input<typeof WorkspaceInsightsUsageQuery>;

/** One automation's runs and model spend in a rolling window. */
const AutomationRecentActivity = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      runs: SafeCount,
      failures: SafeCount,
      /** Estimated provider cost of the model calls its runs made that the reader can see. */
      providerCostMicros: SafeCount,
    })
    .strict(),
);

const AutomationInventoryCursor = /* @__PURE__ */ defineSchema(() =>
  primitives.string.regex(
    /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/,
  ),
);

export const OrganizationInsightsUsageQuery = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      ...Filters,
      /** The agent a chat was started for, by its root chat; matches only usage the caller may see. */
      agentId: repeated(Identifier),
      groupBy: InsightsUsageGroupBy.default("model"),
      seriesGroups: QueryBoolean.optional(),
      limit: queryLimit(200),
      /** Continue only the automation inventory; totals and groups are unchanged. */
      automationCursor: AutomationInventoryCursor.optional(),
    })
    .strict()
    .superRefine(validateWindowQuery),
);
export type OrganizationInsightsUsageQuery = z.infer<typeof OrganizationInsightsUsageQuery>;
export type OrganizationInsightsUsageQueryInput = z.input<typeof OrganizationInsightsUsageQuery>;

/** Organization-capable shared shape; use the workspace parser at workspace scope. */
export const InsightsUsageQuery = OrganizationInsightsUsageQuery;
export type InsightsUsageQuery = OrganizationInsightsUsageQuery;
export type InsightsUsageQueryInput = OrganizationInsightsUsageQueryInput;

export const WorkspaceInsightsCallsQuery = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      ...Filters,
      cursor: OpaqueKey.optional(),
      limit: queryLimit(100),
    })
    .strict()
    .superRefine(validateWindowQuery),
);
export type WorkspaceInsightsCallsQuery = z.infer<typeof WorkspaceInsightsCallsQuery>;
export type WorkspaceInsightsCallsQueryInput = z.input<typeof WorkspaceInsightsCallsQuery>;

export const OrganizationInsightsCallsQuery = WorkspaceInsightsCallsQuery;
export type OrganizationInsightsCallsQuery = z.infer<typeof OrganizationInsightsCallsQuery>;
export type OrganizationInsightsCallsQueryInput = z.input<typeof OrganizationInsightsCallsQuery>;
export const InsightsCallsQuery = OrganizationInsightsCallsQuery;
export type InsightsCallsQuery = OrganizationInsightsCallsQuery;
export type InsightsCallsQueryInput = OrganizationInsightsCallsQueryInput;

/** Missing historical token classes are represented by known-call counters, not guessed zeroes. */
export const InsightsUsageTokens = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      uncachedInput: SafeCount,
      cacheRead: SafeCount,
      cacheWrite: SafeCount,
      output: SafeCount,
      reasoning: SafeCount,
    })
    .strict(),
);
export type InsightsUsageTokens = z.infer<typeof InsightsUsageTokens>;

/**
 * List-price classes only: exact write-time snapshots or flagged historical
 * allocations of each call's recorded total, never repricing that total.
 * chargedMicros is the actual debit-ledger total and has no class split.
 */
export const InsightsUsageClassMicros = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      uncachedInput: SafeCount,
      cacheRead: SafeCount,
      cacheWrite: SafeCount,
      output: SafeCount,
    })
    .strict(),
);
export type InsightsUsageClassMicros = z.infer<typeof InsightsUsageClassMicros>;

const PayerMeasures = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      calls: SafeCount,
      chargedMicros: SafeCount,
      listMicros: SafeCount,
    })
    .strict(),
);

function classTotal(value: InsightsUsageClassMicros): bigint {
  return (
    BigInt(value.uncachedInput) +
    BigInt(value.cacheRead) +
    BigInt(value.cacheWrite) +
    BigInt(value.output)
  );
}

export const InsightsUsageMeasures = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      calls: SafeCount,
      tokenKnownCalls: SafeCount,
      cacheKnownCalls: SafeCount,
      cacheWriteKnownCalls: SafeCount,
      /** Priced calls covered by exact snapshots OR flagged recorded-total allocations. */
      listClassKnownCalls: SafeCount,
      tokens: InsightsUsageTokens,
      /** Actual debit ledger, not a model price that may exceed a clipped debit. */
      chargedMicros: SafeCount,
      listMicros: SafeCount,
      listByClassMicros: InsightsUsageClassMicros.nullable(),
      /** True when any covered class values allocate a historical recorded total. */
      listByClassApprox: primitives.boolean,
      pricedCalls: SafeCount,
      byPayer: z
        .object({
          opengeni_credits: PayerMeasures,
          subscription: PayerMeasures,
          own_key: PayerMeasures,
        })
        .strict(),
    })
    .strict()
    .superRefine((value, context) => {
      for (const field of [
        "tokenKnownCalls",
        "cacheKnownCalls",
        "cacheWriteKnownCalls",
        "pricedCalls",
      ] as const) {
        if (value[field] > value.calls) {
          context.addIssue({
            code: "custom",
            path: [field],
            message: "Known calls cannot exceed calls",
          });
        }
      }
      if (value.listClassKnownCalls > value.pricedCalls) {
        context.addIssue({
          code: "custom",
          path: ["listClassKnownCalls"],
          message: "Class coverage cannot exceed priced calls",
        });
      }
      if (value.listByClassMicros !== null) {
        const coveredTotal = classTotal(value.listByClassMicros);
        if (
          coveredTotal > BigInt(value.listMicros) ||
          (value.listClassKnownCalls === value.pricedCalls &&
            coveredTotal !== BigInt(value.listMicros))
        ) {
          context.addIssue({
            code: "custom",
            path: ["listByClassMicros"],
            message:
              "Covered classes cannot exceed the recorded total; complete coverage must preserve it exactly",
          });
        }
      }
      for (const field of ["calls", "chargedMicros", "listMicros"] as const) {
        const total = Object.values(value.byPayer).reduce(
          (sum, payer) => sum + BigInt(payer[field]),
          0n,
        );
        if (total !== BigInt(value[field])) {
          context.addIssue({
            code: "custom",
            path: ["byPayer"],
            message: `Payer ${field} must sum to the total`,
          });
        }
      }
    }),
);
export type InsightsUsageMeasures = z.infer<typeof InsightsUsageMeasures>;

export const InsightsUsageScope = /* @__PURE__ */ defineSchema(() =>
  z.discriminatedUnion("kind", [
    z
      .object({ kind: z.literal("workspace"), accountId: Identifier, workspaceId: Identifier })
      .strict(),
    z
      .object({ kind: z.literal("organization"), accountId: Identifier, workspaceId: z.null() })
      .strict(),
  ]),
);
export type InsightsUsageScope = z.infer<typeof InsightsUsageScope>;

export const InsightsUsageGroup = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      /** Private/personal keys remain kind-scoped; named source keys are the source value. */
      key: OpaqueKey,
      kind: z.enum([
        "item",
        "other",
        "deleted",
        "private",
        "personal",
        "unfiled",
        "service",
        "restricted",
      ]),
      label: primitives.string,
      provider: OpaqueKey.optional(),
      model: OpaqueKey.optional(),
      workspaceId: Identifier.optional(),
      /** Only an already-authorized people facet key; permits person-only amount selection. */
      personKey: OpaqueKey.optional(),
      you: primitives.optionalBoolean,
      measures: InsightsUsageMeasures,
    })
    .strict(),
);
export type InsightsUsageGroup = z.infer<typeof InsightsUsageGroup>;

const SeriesGroup = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      chargedMicros: SafeCount,
      listMicros: SafeCount,
      tokens: InsightsUsageTokens,
      calls: SafeCount,
      byPayer: InsightsUsageMeasures.shape.byPayer,
    })
    .strict()
    .superRefine((value, context) => {
      for (const field of ["calls", "chargedMicros", "listMicros"] as const) {
        const total = Object.values(value.byPayer).reduce(
          (sum, payer) => sum + BigInt(payer[field]),
          0n,
        );
        if (total !== BigInt(value[field])) {
          context.addIssue({
            code: "custom",
            path: ["byPayer"],
            message: `Payer ${field} must sum to the total`,
          });
        }
      }
    }),
);

export const InsightsUsageSeriesPoint = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      start: UtcDateTime,
      measures: InsightsUsageMeasures,
      /** Top six active groups plus remainder; source uses other:folded to avoid other collisions. */
      groups: z
        .record(primitives.string, SeriesGroup)
        .refine(
          (value) =>
            Object.keys(value).length <= 7 &&
            Object.keys(value).filter((key) => key !== "other" && key !== "other:folded").length <=
              6,
          {
            message: "Series may include at most six groups plus other",
          },
        )
        .optional(),
    })
    .strict(),
);
export type InsightsUsageSeriesPoint = z.infer<typeof InsightsUsageSeriesPoint>;

/** Range/scope-only authorized metadata, not hidden row IDs or unconditional profile hydration. */
export const InsightsUsageFacets = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      workspaces: z.array(
        z
          .object({ id: Identifier, name: primitives.string, personal: primitives.boolean })
          .strict(),
      ),
      providers: z.array(OpaqueKey),
      models: z.array(z.object({ provider: OpaqueKey, model: OpaqueKey }).strict()),
      payers: z.array(OpaqueKey),
      /** Recorded opaque plan keys, with unknown for absent snapshots. */
      plans: z.array(OpaqueKey).default([]),
      /** Capability marker: omit until source/custom support is actually implemented. */
      sources: z.array(InsightsUsageSource).optional(),
      projects: z.array(z.object({ id: Identifier, name: primitives.string }).strict()),
      people: z.array(
        z
          .object({ key: OpaqueKey, name: primitives.nullableString, you: primitives.boolean })
          .strict(),
      ),
      schedules: z.array(z.object({ id: Identifier, name: primitives.string }).strict()),
      /**
       * Agents the caller may see that have usage in the range. Capability
       * marker: servers that answer groupBy=agent and agentId send it.
       */
      agents: z.array(z.object({ id: Identifier, name: primitives.string }).strict()).optional(),
    })
    .strict(),
);
export type InsightsUsageFacets = z.infer<typeof InsightsUsageFacets>;

export const InsightsUsageResponse = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      scope: InsightsUsageScope,
      range: InsightsUsageRange,
      windowStart: UtcDateTime,
      windowEnd: UtcDateTime,
      priorWindowStart: UtcDateTime,
      priorWindowEnd: UtcDateTime,
      bucket: InsightsUsageBucket,
      generatedAt: UtcDateTime,
      dataThrough: UtcDateTime.nullable(),
      totals: InsightsUsageMeasures,
      /** Null for truly empty prior windows; ledger-only money survives missing call facts. */
      prior: InsightsUsageMeasures.nullable(),
      groupBy: InsightsUsageGroupBy,
      groups: z.array(InsightsUsageGroup),
      groupCount: SafeCount,
      groupsTruncated: primitives.boolean,
      series: z.array(InsightsUsageSeriesPoint),
      facets: InsightsUsageFacets,
      /** Organization inventory, independent of model usage. Absent on older servers. */
      automations: z
        .array(
          z
            .object({
              id: Identifier,
              name: z.string(),
              workspaceId: Identifier,
              workspaceName: z.string(),
              /** Runs started in the requested window. */
              fires: SafeCount,
              /** `event` for event triggers, otherwise the schedule type; interval and calendar are `clock`. */
              triggerKind: z.enum(["clock", "event", "manual", "once"]),
              status: z.enum(["active", "paused"]),
              ownerSubjectId: z.string().nullable(),
              /** Who created the automation: a `subject` (person or key) or the `service`. */
              createdByKind: z.string(),
              /** The chat every run continues, or null when each run starts a new chat. */
              chatId: Identifier.nullable(),
              lastRunAt: UtcDateTime.nullable(),
              /** Rolling windows ending now, independent of the requested range. */
              recent: z
                .object({
                  "24h": AutomationRecentActivity,
                  "7d": AutomationRecentActivity,
                  "30d": AutomationRecentActivity,
                })
                .strict(),
            })
            .strict(),
        )
        .optional(),
      automationNextCursor: AutomationInventoryCursor.nullable().optional(),
      /**
       * The ranges this server answers. Servers older than the rolling hour
       * ranges omit it; they answer only the six calendar presets.
       */
      availableRanges: z.array(InsightsUsageRange).optional(),
    })
    .strict()
    .superRefine((value, context) => {
      const windowStart = Date.parse(value.windowStart);
      const windowEnd = Date.parse(value.windowEnd);
      const priorWindowStart = Date.parse(value.priorWindowStart);
      const priorWindowEnd = Date.parse(value.priorWindowEnd);
      if (windowStart > windowEnd) {
        context.addIssue({
          code: "custom",
          path: ["windowEnd"],
          message: "Window end must not precede start",
        });
      }
      if (priorWindowStart > priorWindowEnd) {
        context.addIssue({
          code: "custom",
          path: ["priorWindowEnd"],
          message: "Prior window end must not precede start",
        });
      }
      // At an exact UTC range boundary, elapsed current/prior windows can be
      // zero-length. Preserve that canonical window instead of inventing a future end.
      if (windowStart === windowEnd) {
        if (
          value.totals.calls !== 0 ||
          value.totals.chargedMicros !== 0 ||
          value.totals.listMicros !== 0 ||
          Object.values(value.totals.tokens).some((tokens) => tokens !== 0)
        ) {
          context.addIssue({
            code: "custom",
            path: ["totals"],
            message: "Zero-length windows must have empty measures",
          });
        }
        if (value.groups.length !== 0 || value.groupCount !== 0 || value.groupsTruncated) {
          context.addIssue({
            code: "custom",
            path: ["groups"],
            message: "Zero-length windows must have no groups",
          });
        }
        if (value.series.length !== 0) {
          context.addIssue({
            code: "custom",
            path: ["series"],
            message: "Zero-length windows must have no series points",
          });
        }
      }
      if (priorWindowStart === priorWindowEnd && value.prior !== null) {
        context.addIssue({
          code: "custom",
          path: ["prior"],
          message: "Zero-length prior windows must have null measures",
        });
      }
      if (value.bucket !== insightsUsageBucket(value.range, windowEnd - windowStart)) {
        context.addIssue({
          code: "custom",
          path: ["bucket"],
          message: "Bucket is automatic for the range",
        });
      }
      // Model-call facts can soft-fail after money is recorded. Preserve those
      // amounts without inventing calls or known token/class coverage.
      if (
        value.prior?.calls === 0 &&
        value.prior.chargedMicros === 0 &&
        value.prior.listMicros === 0
      ) {
        context.addIssue({
          code: "custom",
          path: ["prior"],
          message: "Prior without recorded calls or money must be null",
        });
      }
      if (value.range === "custom") {
        for (const field of [
          "windowStart",
          "windowEnd",
          "priorWindowStart",
          "priorWindowEnd",
        ] as const) {
          if (!CustomUtcDateTime.safeParse(value[field]).success) {
            context.addIssue({
              code: "custom",
              path: [field],
              message: "Custom UTC boundaries must use years 0001 through 9999",
            });
          }
        }
        if (
          windowStart === windowEnd ||
          windowEnd - windowStart > CUSTOM_MAX_DAYS * DAY_MS ||
          priorWindowStart !== windowStart - (windowEnd - windowStart) ||
          priorWindowEnd !== windowStart
        ) {
          context.addIssue({
            code: "custom",
            path: ["windowEnd"],
            message:
              "Custom windows must span at most 370 days with an immediate equal-duration prior",
          });
        }
      }
      if (value.groupBy === "source") {
        for (const [index, group] of value.groups.entries()) {
          if (group.kind === "item" && !InsightsUsageSource.safeParse(group.key).success) {
            context.addIssue({
              code: "custom",
              path: ["groups", index, "key"],
              message: "Named source keys must equal their source value",
            });
          }
          if (group.kind === "other" && group.key !== "other:folded") {
            context.addIssue({
              code: "custom",
              path: ["groups", index, "key"],
              message: "Source remainder must use other:folded, distinct from the other source",
            });
          }
        }
        for (const [index, point] of value.series.entries()) {
          if (
            point.groups &&
            Object.keys(point.groups).filter((key) => key !== "other:folded").length > 6
          ) {
            context.addIssue({
              code: "custom",
              path: ["series", index, "groups"],
              message: "Source series permits six named groups plus other:folded",
            });
          }
        }
      }
      const peopleKeys = new Set(value.facets.people.map((person) => person.key));
      for (const [index, group] of value.groups.entries()) {
        if (group.personKey !== undefined && !peopleKeys.has(group.personKey)) {
          context.addIssue({
            code: "custom",
            path: ["groups", index, "personKey"],
            message: "Person amount keys must come from the authorized people facets",
          });
        }
      }
    }),
);
export type InsightsUsageResponse = z.infer<typeof InsightsUsageResponse>;

/** Backend must omit unreadable calls entirely; this schema grants no access. */
export const InsightsCall = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      id: Identifier,
      occurredAt: UtcDateTime,
      workspaceId: Identifier,
      sessionId: Identifier.nullable(),
      sessionTitle: primitives.nullableString,
      sessionKind: z.enum(["visible", "private", "deleted"]),
      personKey: OpaqueKey.nullable(),
      provider: OpaqueKey,
      model: OpaqueKey,
      payer: InsightsUsagePayer,
      tokens: InsightsUsageTokens.nullable(),
      chargedMicros: SafeCount,
      listMicros: SafeCount.nullable(),
      listByClassMicros: InsightsUsageClassMicros.nullable(),
      /**
       * Where the route that served the call processed it. Null for calls
       * recorded before calls carried a processing residency; unknown is never EU.
       * Undefined in responses from servers older than this release.
       */
      processingGeography: ModelProcessingGeography.nullable(),
    })
    .strict()
    .superRefine((value, context) => {
      if (
        value.sessionKind === "private" &&
        (value.sessionId !== null || value.sessionTitle !== null)
      ) {
        context.addIssue({
          code: "custom",
          path: ["sessionKind"],
          message: "Private calls expose no session id or title",
        });
      }
      if (
        value.listByClassMicros !== null &&
        (value.listMicros === null ||
          classTotal(value.listByClassMicros) !== BigInt(value.listMicros))
      ) {
        context.addIssue({
          code: "custom",
          path: ["listByClassMicros"],
          message: "Call list classes must sum to its recorded listMicros",
        });
      }
    }),
);
export type InsightsCall = z.infer<typeof InsightsCall>;

export const InsightsCallsResponse = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      calls: z.array(InsightsCall).max(100),
      nextCursor: OpaqueKey.nullable(),
    })
    .strict(),
);
export type InsightsCallsResponse = z.infer<typeof InsightsCallsResponse>;
