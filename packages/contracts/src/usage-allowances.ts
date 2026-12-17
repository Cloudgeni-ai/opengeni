import * as primitives from "./primitives";
import { defineSchema } from "./define-schema";
import { z } from "zod";

/** Credit amounts are integer USD micros (1 USD = 1,000,000), never floating-point dollars. */
export const AllowanceCredits = /* @__PURE__ */ defineSchema(() =>
  primitives.nonnegativeInteger.safe(),
);
const Version = /* @__PURE__ */ defineSchema(() => primitives.nonnegativeInteger.safe());
const Timestamp = /* @__PURE__ */ defineSchema(() => primitives.string.datetime({ offset: true }));
const OperationId = /* @__PURE__ */ defineSchema(() =>
  z
    .string()
    .min(1)
    .max(256)
    .refine(
      (value) =>
        value.trim().length > 0 &&
        !value.includes("\0") &&
        !/[\uD800-\uDFFF]/u.test(value) &&
        new TextEncoder().encode(value).byteLength <= 256,
    ),
);
const SubjectId = /* @__PURE__ */ defineSchema(() =>
  z
    .string()
    .min(1)
    .max(1024)
    .refine((value) => !value.includes("\0")),
);

/**
 * A share scales with the current workspace pool, including unexpired grants.
 * Shares may exceed 1 and their sum may exceed 1: they are ceilings, not reserved
 * allocations. Concurrent/in-flight calls can overshoot a ceiling; enforcement
 * happens before the next call, after actual usage is settled.
 * null removes the override and uses the workspace's memberDefault.
 */
export const MemberAllowanceRule = /* @__PURE__ */ defineSchema(() =>
  z.union([
    z.object({ share: z.number().finite().nonnegative() }).strict(),
    z.object({ credits: AllowanceCredits }).strict(),
    z.null(),
  ]),
);
export type MemberAllowanceRule = z.infer<typeof MemberAllowanceRule>;

export const MemberAllowanceDefault = /* @__PURE__ */ defineSchema(() =>
  z.union([
    z.enum(["none", "equal_share"]),
    z.object({ share: z.number().finite().nonnegative() }).strict(),
    z.object({ credits: AllowanceCredits }).strict(),
  ]),
);
export type MemberAllowanceDefault = z.infer<typeof MemberAllowanceDefault>;

const Thresholds = /* @__PURE__ */ defineSchema(() =>
  z.array(z.number().finite().positive().max(1)).max(16),
);
/**
 * How model calls that spend no Opengeni credits count: subscription
 * connections, workspace-owned keys and deployments without credit billing.
 * "ignore" (the default) keeps the allowance credit-only. "list_price" counts
 * each such call at its configured list-price estimate in USD micros and
 * admits those turns against the allowance; calls without a list price are
 * not counted.
 * A shared workspace sets it on its budget; a Personal workspace without a
 * budget of its own follows its organization's
 * `personalWorkspaceUnbilledUsage`.
 */
export const UnbilledUsageMetering = /* @__PURE__ */ defineSchema(() =>
  z.enum(["ignore", "list_price"]),
);
export type UnbilledUsageMetering = z.infer<typeof UnbilledUsageMetering>;
/** Omitted threshold lists default to [0.8, 1]. Monthly boundaries are UTC. */
export const WorkspaceAllowanceConfig = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      includedCredits: AllowanceCredits,
      period: z.enum(["monthly", "none"]),
      anchorDay: z.number().int().min(1).max(31).optional(),
      memberDefault: MemberAllowanceDefault.optional(),
      thresholds: z
        .object({ workspace: Thresholds.optional(), member: Thresholds.optional() })
        .strict()
        .optional(),
      unbilledUsage: UnbilledUsageMetering.optional(),
    })
    .strict(),
);
export type WorkspaceAllowanceConfig = z.infer<typeof WorkspaceAllowanceConfig>;

export const WorkspaceAllowance = /* @__PURE__ */ defineSchema(() =>
  WorkspaceAllowanceConfig.extend({ version: Version.min(1) }),
);
export type WorkspaceAllowance = z.infer<typeof WorkspaceAllowance>;
/**
 * Lifecycle version survives clear. version=0 means never configured; a null
 * config with a positive version is cleared. Use this version for recreation.
 * The existing nullable configuration read remains unchanged.
 */
export const WorkspaceAllowanceState = /* @__PURE__ */ defineSchema(() =>
  z
    .object({ version: Version, config: WorkspaceAllowance.nullable() })
    .strict()
    .refine((state) => state.config === null || state.config.version === state.version, {
      message: "Allowance configuration and lifecycle versions must match",
      path: ["config", "version"],
    }),
);
export type WorkspaceAllowanceState = z.infer<typeof WorkspaceAllowanceState>;
export const SetWorkspaceAllowanceRequest = /* @__PURE__ */ defineSchema(() =>
  WorkspaceAllowanceConfig.extend({
    expectedVersion: Version,
  }),
);
export type SetWorkspaceAllowanceRequest = z.infer<typeof SetWorkspaceAllowanceRequest>;
/** Reuse operationId and the exact expectedVersion to recover a lost clear
 * receipt. A later lifecycle change conflicts; read the state before deciding
 * on a new mutation, never guess a version or change it for a retry. */
export const ClearWorkspaceAllowanceRequest = /* @__PURE__ */ defineSchema(() =>
  z.object({ expectedVersion: Version.min(1), operationId: OperationId.optional() }).strict(),
);
export type ClearWorkspaceAllowanceRequest = z.infer<typeof ClearWorkspaceAllowanceRequest>;
export const ClearWorkspaceAllowanceResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({ version: Version.min(1) }).strict(),
);
export type ClearWorkspaceAllowanceResponse = z.infer<typeof ClearWorkspaceAllowanceResponse>;

/** Reuse the operationId and exact request to recover an uncertain grant response. */
export const GrantWorkspaceCreditsRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      operationId: OperationId,
      credits: AllowanceCredits.positive(),
      expiresAt: Timestamp.nullable().optional(),
    })
    .strict(),
);
export type GrantWorkspaceCreditsRequest = z.infer<typeof GrantWorkspaceCreditsRequest>;
export const WorkspaceCreditGrant = /* @__PURE__ */ defineSchema(() =>
  GrantWorkspaceCreditsRequest.extend({
    remaining: AllowanceCredits,
    expiresAt: Timestamp.nullable(),
  }),
);
export type WorkspaceCreditGrant = z.infer<typeof WorkspaceCreditGrant>;

export const SetMemberAllowanceRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      rule: MemberAllowanceRule,
      expectedVersion: Version,
    })
    .strict(),
);
export type SetMemberAllowanceRequest = z.infer<typeof SetMemberAllowanceRequest>;
export const MemberAllowance = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      subjectId: SubjectId,
      rule: MemberAllowanceRule,
      version: Version,
    })
    .strict(),
);
export type MemberAllowance = z.infer<typeof MemberAllowance>;

export const UsageAllowancePeriod = /* @__PURE__ */ defineSchema(() =>
  z.union([z.literal("current"), primitives.string.regex(/^\d{4}-(0[1-9]|1[0-2])$/)]),
);
export type UsageAllowancePeriod = z.infer<typeof UsageAllowancePeriod>;
export const GetUsageRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      period: UsageAllowancePeriod.optional(),
      limit: z.number().int().min(1).max(200).optional(),
      cursor: z.string().min(1).max(2048).optional(),
    })
    .strict(),
);
export type GetUsageRequest = z.infer<typeof GetUsageRequest>;
export const GetMyUsageRequest = /* @__PURE__ */ defineSchema(() =>
  GetUsageRequest.pick({ period: true }),
);
export type GetMyUsageRequest = z.infer<typeof GetMyUsageRequest>;

export const UsageAllowanceStatus = /* @__PURE__ */ defineSchema(() =>
  z.enum(["ok", "warning", "exhausted"]),
);
export type UsageAllowanceStatus = z.infer<typeof UsageAllowanceStatus>;
export const UsageAllowanceWindow = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      start: Timestamp.nullable(),
      end: Timestamp.nullable(),
    })
    .strict(),
);
export type UsageAllowanceWindow = z.infer<typeof UsageAllowanceWindow>;
const Usage = /* @__PURE__ */ defineSchema(() =>
  z.object({
    limit: AllowanceCredits.nullable(),
    used: AllowanceCredits,
    remaining: z.number().int().safe().nullable(),
    /** Display this ratio rather than raw USD micros in human-facing products. */
    fraction: z.number().finite().nonnegative().nullable(),
    status: UsageAllowanceStatus,
    resetsAt: Timestamp.nullable(),
  }),
);
export const WorkspaceAllowanceUsage = /* @__PURE__ */ defineSchema(() =>
  Usage.extend({
    includedCredits: AllowanceCredits,
    grantsRemaining: AllowanceCredits,
  }).strict(),
);
export type WorkspaceAllowanceUsage = z.infer<typeof WorkspaceAllowanceUsage>;
export const MemberAllowanceUsage = /* @__PURE__ */ defineSchema(() =>
  Usage.extend({
    subjectId: SubjectId,
    externalIdentity: z
      .object({ source: primitives.string, externalId: primitives.string })
      .strict()
      .nullable(),
    rule: MemberAllowanceRule,
    version: Version,
  }).strict(),
);
export type MemberAllowanceUsage = z.infer<typeof MemberAllowanceUsage>;
/** /usage/me returns only the authenticated subject's member row, never the roster. */
export const WorkspaceUsageResponse = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      /**
       * The unit of every amount (`limit`, `used`, `remaining`,
       * `includedCredits`, `grantsRemaining`): integer USD micros, 1 USD =
       * 1,000,000. Absent from servers that predate it; the unit is the same.
       */
      unit: z.literal("usd_micros").optional(),
      /**
       * The window the counters cover. Without a configured budget this is
       * still the calendar month (UTC) being counted; null when the window
       * is unknown (a past month with no recorded history) or lifetime.
       */
      period: UsageAllowanceWindow,
      workspace: WorkspaceAllowanceUsage,
      members: z.array(MemberAllowanceUsage),
      nextCursor: primitives.nullableString,
      /**
       * How usage that spends no Opengeni credits counts toward these limits:
       * "list_price" when it is included at its list price, "ignore" when
       * only credits count. Absent from servers that predate it.
       */
      unbilledUsage: UnbilledUsageMetering.optional(),
    })
    .strict(),
);
export type WorkspaceUsageResponse = z.infer<typeof WorkspaceUsageResponse>;

export const AllowanceExhaustedRefusal = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      code: z.literal("allowance_exhausted"),
      scope: z.enum(["workspace", "member"]),
      resetsAt: Timestamp.nullable(),
      subjectId: SubjectId.optional(),
      message: primitives.string,
    })
    .strict(),
);
export type AllowanceExhaustedRefusal = z.infer<typeof AllowanceExhaustedRefusal>;
