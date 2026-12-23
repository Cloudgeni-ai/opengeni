import { z } from "zod";
import * as primitives from "../primitives";
import { defineSchema } from "../define-schema";

export const LimitAction = /* @__PURE__ */ defineSchema(() =>
  z.enum([
    "agent_run:create",
    "tokens:consume",
    "file:upload",
    "document:index",
    "schedule:create",
    "workspace:create",
    "api_key:create",
  ]),
);

export type LimitAction = z.infer<typeof LimitAction>;

export const StaticUsageLimits = /* @__PURE__ */ defineSchema(() =>
  z.object({
    maxWorkspacesPerAccount: z.number().int().positive().optional(),
    maxApiKeysPerWorkspace: z.number().int().positive().optional(),
    maxSchedulesPerWorkspace: z.number().int().positive().optional(),
    maxFileUploadBytes: z.number().int().positive().optional(),
    maxMonthlyAgentRunsPerWorkspace: z.number().int().positive().optional(),
    maxMonthlyTokensPerWorkspace: z.number().int().positive().optional(),
    maxMonthlyCostMicrosPerAccount: z.number().int().positive().optional(),
    maxDocumentIndexedChunksPerWorkspace: z.number().int().positive().optional(),
  }),
);

export type StaticUsageLimits = z.infer<typeof StaticUsageLimits>;

export const EntitlementValue = /* @__PURE__ */ defineSchema(() =>
  z.union([primitives.boolean, primitives.string, z.number(), z.array(primitives.string)]),
);

export type EntitlementValue = z.infer<typeof EntitlementValue>;

export const Entitlements = /* @__PURE__ */ defineSchema(() =>
  z.record(primitives.nonEmptyString, EntitlementValue),
);

export type Entitlements = z.infer<typeof Entitlements>;

export const LimitDecision = /* @__PURE__ */ defineSchema(() =>
  z.discriminatedUnion("allowed", [
    z.object({ allowed: z.literal(true) }),
    z.object({
      allowed: z.literal(false),
      code: primitives.string,
      message: primitives.string,
      scope: z.enum(["workspace", "member"]).optional(),
      resetsAt: z.string().nullable().optional(),
      subjectId: z.string().optional(),
    }),
  ]),
);

export type LimitDecision = z.infer<typeof LimitDecision>;

// ============ P3 — Entitlements port (§7.5) ============
//
// The host-providable admission seam over Opengeni's TWO existing admission
// sites: the API edge (`checkLimit`/`requireLimit`, billing/limits.ts) AND the
// worker edge (`ensureRunAllowed`, agent-turn.ts — both turn-entry and the
// mid-stream budget valve). A host that owns its OWN ledger/meter binds this to
// keep Opengeni from re-deriving admission from its local ledger.
//
// CRITICAL CONTRACT: `admitRun` returns a transport-neutral allow/deny decision
// (+ optional structured reason + the echoed quantity it admitted) and NEVER
// exposes `getBillingBalance` or any ledger internals — the host's balance math
// stays on the host side of the boundary. This is what lets the same port serve
// both PUSH (host funds Opengeni's ledger; admission is a LOCAL read of that
// funded ledger) and PULL (a network callback to the host's own meter).
//
// `action` is a free `string` (NOT the internal `LimitAction` enum) so a host
// meter can key on actions Opengeni does not model. `quantity` is the units the
// caller is about to consume (tokens, bytes, 1 run, …); the decision MAY echo
// the admitted quantity so a PULL host can grant a partial allowance.
export const EntitlementDecision = /* @__PURE__ */ defineSchema(() =>
  z.discriminatedUnion("allowed", [
    z.object({ allowed: z.literal(true), quantity: z.number().optional() }),
    z.object({
      allowed: z.literal(false),
      reason: primitives.string,
      code: z.string().optional(),
      quantity: z.number().optional(),
    }),
  ]),
);

export type EntitlementDecision = z.infer<typeof EntitlementDecision>;

export type AdmitRunInput = {
  accountId: string;
  workspaceId: string;
  action: string;
  quantity: number;
};

export type EntitlementsPort = {
  admitRun(input: AdmitRunInput): Promise<EntitlementDecision>;
};
