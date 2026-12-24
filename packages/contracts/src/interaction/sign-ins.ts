import { z } from "zod";
import * as primitives from "../primitives";
import { defineSchema } from "../define-schema";
import {
  InteractionCredentialAuthorityRef,
  InteractionPlacement,
  boundedHttpUrl,
  boundedOpaqueId,
  boundedUrl,
  canonicalWebOrigin,
  opaqueGeneration,
} from "./primitives";

export const SiteAuthAuthority = /* @__PURE__ */ defineSchema(() =>
  z.discriminatedUnion("kind", [
    z
      .object({
        id: boundedOpaqueId,
        kind: z.literal("external_provider"),
        label: primitives.string.trim().min(1).max(200),
        adapterId: boundedOpaqueId,
        /** Opaque provider-owned auth-connection reference. It is meaningful
         * only to the named adapter and never treated as credential material. */
        connectionId: boundedOpaqueId,
        credential: InteractionCredentialAuthorityRef.nullable(),
      })
      .strict(),
  ]),
);

export type SiteAuthAuthority = z.infer<typeof SiteAuthAuthority>;

export const SiteAuthMethod = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      id: boundedOpaqueId,
      kind: z.enum(["password", "sso", "magic_link", "passkey", "external"]),
      label: primitives.string.trim().min(1).max(200),
      authorityIds: z.array(boundedOpaqueId).min(1).max(32),
    })
    .strict(),
);

export type SiteAuthMethod = z.infer<typeof SiteAuthMethod>;

export const SiteAuthHealthPolicy = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      mode: z.enum(["on_use", "maintained"]),
      intervalSeconds: z.number().int().min(60).max(31_536_000).nullable(),
      automaticRepair: primitives.boolean,
    })
    .strict()
    .superRefine((policy, context) => {
      if (policy.mode === "maintained" && policy.intervalSeconds === null) {
        context.addIssue({ code: "custom", message: "maintained auth requires an interval" });
      }
      if (policy.mode === "on_use" && policy.intervalSeconds !== null) {
        context.addIssue({ code: "custom", message: "on-use auth cannot have an interval" });
      }
    }),
);

export type SiteAuthHealthPolicy = z.infer<typeof SiteAuthHealthPolicy>;

export const SiteAuthVerificationState = /* @__PURE__ */ defineSchema(() =>
  z.enum(["unknown", "verified", "needs_repair", "failed"]),
);

export type SiteAuthVerificationState = z.infer<typeof SiteAuthVerificationState>;

export const SiteAuthMaintenance = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      action: z.enum(["health_check", "repair"]),
      /** Hidden until the durable session start has been confirmed. */
      sessionId: primitives.nullableUuid,
      dueAt: primitives.string.datetime({ offset: true }),
      startedAt: primitives.string.datetime({ offset: true }).nullable(),
    })
    .strict(),
);

export type SiteAuthMaintenance = z.infer<typeof SiteAuthMaintenance>;

/** Trusted service provenance for scheduler-authored maintenance sessions. */
export const SITE_AUTH_MAINTENANCE_OPERATION_CONTEXT_KEY =
  "opengeniSiteAuthMaintenanceOperationId" as const;

export const SITE_AUTH_MAINTENANCE_CONNECTION_CONTEXT_KEY = "opengeniSiteAuthConnectionId" as const;

const SiteAuthConnectionConfiguration = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      name: primitives.string.trim().min(1).max(200),
      accountLabel: primitives.string.trim().min(1).max(200),
      origins: z.array(canonicalWebOrigin).min(1).max(64),
      loginUrl: boundedHttpUrl.nullable(),
      verificationUrlPrefixes: z.array(boundedHttpUrl).max(32),
      authorities: z.array(SiteAuthAuthority).min(1).max(32),
      methods: z.array(SiteAuthMethod).min(1).max(32),
      preferredIdentityId: primitives.nullableUuid,
      preferredPlacement: InteractionPlacement.nullable(),
      preferredNetworkRouteId: primitives.nullableUuid,
      healthPolicy: SiteAuthHealthPolicy,
    })
    .strict(),
);

function validateSiteAuthConfiguration(
  connection: z.infer<typeof SiteAuthConnectionConfiguration>,
  context: z.RefinementCtx,
): void {
  if (
    connection.preferredIdentityId &&
    (connection.preferredPlacement?.kind === "attached_device" ||
      connection.preferredPlacement?.kind === "external_provider")
  ) {
    context.addIssue({
      code: "custom",
      path: ["preferredIdentityId"],
      message: "the preferred placement owns its live profile identity",
    });
  }
  if (new Set(connection.origins).size !== connection.origins.length) {
    context.addIssue({ code: "custom", path: ["origins"], message: "origins repeat" });
  }
  if (
    new Set(connection.verificationUrlPrefixes).size !== connection.verificationUrlPrefixes.length
  ) {
    context.addIssue({
      code: "custom",
      path: ["verificationUrlPrefixes"],
      message: "verification URL prefixes repeat",
    });
  }
  const allowedOrigins = new Set(connection.origins);
  const checkedUrls = [
    ...(connection.loginUrl ? [{ path: ["loginUrl"], value: connection.loginUrl }] : []),
    ...connection.verificationUrlPrefixes.map((value, index) => ({
      path: ["verificationUrlPrefixes", index],
      value,
    })),
  ];
  for (const checked of checkedUrls) {
    let origin: string;
    try {
      origin = new URL(checked.value).origin;
    } catch {
      continue; // `boundedHttpUrl` already reports a malformed URL.
    }
    if (!allowedOrigins.has(origin)) {
      context.addIssue({
        code: "custom",
        path: checked.path,
        message: "URL origin must be explicitly allowed",
      });
    }
  }
  const authorityIds = new Set(connection.authorities.map((authority) => authority.id));
  if (authorityIds.size !== connection.authorities.length) {
    context.addIssue({ code: "custom", path: ["authorities"], message: "authority ids repeat" });
  }
  const methodIds = new Set(connection.methods.map((method) => method.id));
  if (methodIds.size !== connection.methods.length) {
    context.addIssue({ code: "custom", path: ["methods"], message: "method ids repeat" });
  }
  for (const [index, method] of connection.methods.entries()) {
    if (new Set(method.authorityIds).size !== method.authorityIds.length) {
      context.addIssue({
        code: "custom",
        path: ["methods", index, "authorityIds"],
        message: "method authority ids repeat",
      });
    }
    if (method.authorityIds.some((id) => !authorityIds.has(id))) {
      context.addIssue({
        code: "custom",
        path: ["methods", index, "authorityIds"],
        message: "method references an unknown authority",
      });
    }
  }
}

export const SiteAuthConnection = /* @__PURE__ */ defineSchema(() =>
  SiteAuthConnectionConfiguration.extend({
    id: primitives.uuid,
    accountId: primitives.uuid,
    workspaceId: primitives.uuid,
    status: z.enum(["active", "archived"]),
    verificationState: SiteAuthVerificationState,
    lastVerifiedAt: primitives.string.datetime({ offset: true }).nullable(),
    lastVerifiedUrl: boundedUrl.nullable(),
    lastCheckedAt: primitives.string.datetime({ offset: true }).nullable(),
    nextCheckAt: primitives.string.datetime({ offset: true }).nullable(),
    maintenance: SiteAuthMaintenance.nullable(),
    repairCode: boundedOpaqueId.nullable(),
    version: primitives.positiveInteger.max(Number.MAX_SAFE_INTEGER),
    createdBySubjectId: z.string().min(1).max(1_024),
    createdAt: primitives.string.datetime({ offset: true }),
    updatedAt: primitives.string.datetime({ offset: true }),
  }).superRefine(validateSiteAuthConfiguration),
);

export type SiteAuthConnection = z.infer<typeof SiteAuthConnection>;

export const SiteAuthConnectionListResponse = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      revision: primitives.nonnegativeInteger.max(Number.MAX_SAFE_INTEGER),
      connections: z.array(SiteAuthConnection).max(10_000),
    })
    .strict(),
);

export type SiteAuthConnectionListResponse = z.infer<typeof SiteAuthConnectionListResponse>;

export const CreateSiteAuthConnectionRequest = /* @__PURE__ */ defineSchema(() =>
  SiteAuthConnectionConfiguration.extend({
    operationId: primitives.uuid,
  }).superRefine(validateSiteAuthConfiguration),
);

export type CreateSiteAuthConnectionRequest = z.infer<typeof CreateSiteAuthConnectionRequest>;

export const UpdateSiteAuthConnectionRequest = /* @__PURE__ */ defineSchema(() =>
  SiteAuthConnectionConfiguration.partial()
    .extend({
      operationId: primitives.uuid,
      expectedVersion: primitives.positiveInteger.max(Number.MAX_SAFE_INTEGER),
      status: z.enum(["active", "archived"]).optional(),
    })
    .strict()
    .refine(
      (value) =>
        Object.keys(value).some((key) => !["operationId", "expectedVersion"].includes(key)),
      {
        message: "site auth connection update is empty",
      },
    ),
);

export type UpdateSiteAuthConnectionRequest = z.infer<typeof UpdateSiteAuthConnectionRequest>;

export const SiteAuthConnectionMutationResponse = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      connection: SiteAuthConnection,
      operationId: primitives.uuid,
      replayed: primitives.boolean,
    })
    .strict(),
);

export type SiteAuthConnectionMutationResponse = z.infer<typeof SiteAuthConnectionMutationResponse>;

export const AuthRunState = /* @__PURE__ */ defineSchema(() =>
  z.enum([
    "discovering",
    "awaiting_choice",
    "awaiting_external_action",
    "working",
    "verified",
    "failed",
    "cancelled",
  ]),
);

export type AuthRunState = z.infer<typeof AuthRunState>;

export const AuthRunChoice = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      id: boundedOpaqueId,
      label: primitives.string.trim().min(1).max(200),
      methodId: boundedOpaqueId,
    })
    .strict(),
);

export type AuthRunChoice = z.infer<typeof AuthRunChoice>;

export const AuthRunExternalAction = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      kind: z.enum(["push", "security_key", "passkey", "device", "human", "other"]),
      label: primitives.string.trim().min(1).max(500),
      expiresAt: primitives.string.datetime({ offset: true }).nullable(),
    })
    .strict(),
);

export type AuthRunExternalAction = z.infer<typeof AuthRunExternalAction>;

export const AuthRun = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      id: primitives.uuid,
      accountId: primitives.uuid,
      workspaceId: primitives.uuid,
      siteAuthConnectionId: primitives.uuid,
      browserSessionId: primitives.uuid,
      targetId: boundedOpaqueId,
      controllerGeneration: opaqueGeneration,
      targetGeneration: opaqueGeneration,
      documentGeneration: opaqueGeneration.nullable(),
      purpose: z.enum(["authenticate", "health_check", "repair"]),
      methodId: boundedOpaqueId.nullable(),
      authorityId: boundedOpaqueId.nullable(),
      state: AuthRunState,
      choices: z.array(AuthRunChoice).max(64),
      externalAction: AuthRunExternalAction.nullable(),
      interventionId: primitives.nullableUuid,
      verifiedUrl: boundedUrl.nullable(),
      failureCode: boundedOpaqueId.nullable(),
      version: primitives.positiveInteger.max(Number.MAX_SAFE_INTEGER),
      operationId: primitives.uuid,
      createdBySubjectId: z.string().min(1).max(1_024),
      createdAt: primitives.string.datetime({ offset: true }),
      updatedAt: primitives.string.datetime({ offset: true }),
      settledAt: primitives.string.datetime({ offset: true }).nullable(),
    })
    .strict()
    .superRefine((run, context) => {
      const settled =
        run.state === "verified" || run.state === "failed" || run.state === "cancelled";
      if (settled !== (run.settledAt !== null)) {
        context.addIssue({
          code: "custom",
          path: ["settledAt"],
          message: "settled state and timestamp must agree",
        });
      }
      if ((run.state === "verified") !== (run.verifiedUrl !== null)) {
        context.addIssue({
          code: "custom",
          path: ["verifiedUrl"],
          message: "verified URL requires verified state",
        });
      }
      if ((run.state === "failed") !== (run.failureCode !== null)) {
        context.addIssue({
          code: "custom",
          path: ["failureCode"],
          message: "failure code requires failed state",
        });
      }
      if ((run.state === "awaiting_choice") !== run.choices.length > 0) {
        context.addIssue({
          code: "custom",
          path: ["choices"],
          message: "choices require awaiting-choice state",
        });
      }
      if ((run.state === "awaiting_external_action") !== (run.externalAction !== null)) {
        context.addIssue({
          code: "custom",
          path: ["externalAction"],
          message: "external action requires its waiting state",
        });
      }
    }),
);

export type AuthRun = z.infer<typeof AuthRun>;

export const AuthRunListResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({ runs: z.array(AuthRun).max(10_000) }).strict(),
);

export type AuthRunListResponse = z.infer<typeof AuthRunListResponse>;

export const AuthRunMutationResponse = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      run: AuthRun,
      operationId: primitives.uuid,
      replayed: primitives.boolean,
    })
    .strict(),
);

export type AuthRunMutationResponse = z.infer<typeof AuthRunMutationResponse>;

export const StartAuthRunRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      operationId: primitives.uuid,
      siteAuthConnectionId: primitives.uuid,
      targetId: boundedOpaqueId,
      expectedTargetGeneration: opaqueGeneration,
      expectedDocumentGeneration: opaqueGeneration.nullable(),
      purpose: z.enum(["authenticate", "health_check", "repair"]).optional(),
      methodId: boundedOpaqueId.optional(),
      authorityId: boundedOpaqueId.optional(),
    })
    .strict(),
);

export type StartAuthRunRequest = z.infer<typeof StartAuthRunRequest>;

export const ReportAuthRunPayload = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      expectedVersion: primitives.positiveInteger.max(Number.MAX_SAFE_INTEGER),
      methodId: boundedOpaqueId.optional(),
      authorityId: boundedOpaqueId.optional(),
      state: z.enum([
        "awaiting_choice",
        "awaiting_external_action",
        "working",
        "failed",
        "cancelled",
      ]),
      choices: z.array(AuthRunChoice).max(64).optional(),
      externalAction: AuthRunExternalAction.nullable().optional(),
      failureCode: boundedOpaqueId.nullable().optional(),
    })
    .strict()
    .superRefine((report, context) => {
      if ((report.state === "awaiting_choice") !== Boolean(report.choices?.length)) {
        context.addIssue({
          code: "custom",
          path: ["choices"],
          message: "choices require awaiting-choice state",
        });
      }
      if ((report.state === "awaiting_external_action") !== Boolean(report.externalAction)) {
        context.addIssue({
          code: "custom",
          path: ["externalAction"],
          message: "external action requires its waiting state",
        });
      }
      if ((report.state === "failed") !== Boolean(report.failureCode)) {
        context.addIssue({
          code: "custom",
          path: ["failureCode"],
          message: "failure code requires failed state",
        });
      }
    }),
);

export type ReportAuthRunPayload = z.infer<typeof ReportAuthRunPayload>;

export const ReportAuthRunRequest = /* @__PURE__ */ defineSchema(() =>
  ReportAuthRunPayload.safeExtend({
    operationId: primitives.uuid,
  }),
);

export type ReportAuthRunRequest = z.infer<typeof ReportAuthRunRequest>;

/** Public request for advancing a provider-managed AuthRun. Provider secrets,
 * profile names, browser ids, and hosted-login URLs stay behind browserd. */
export const ExternalAuthRunRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      operationId: primitives.uuid,
      expectedVersion: primitives.positiveInteger.max(Number.MAX_SAFE_INTEGER),
      action: z.enum(["start", "poll"]),
    })
    .strict(),
);

export type ExternalAuthRunRequest = z.infer<typeof ExternalAuthRunRequest>;

export const ExternalAuthRunResponse = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      run: AuthRun,
      status: z.enum(["working", "needs_human", "ready_to_verify", "failed"]),
      operationId: primitives.uuid,
      replayed: primitives.boolean,
    })
    .strict(),
);

export type ExternalAuthRunResponse = z.infer<typeof ExternalAuthRunResponse>;

/** Human-only request for opening the provider's ephemeral hosted login UI. */
export const ExternalAuthInteractiveRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      operationId: primitives.uuid,
      expectedVersion: primitives.positiveInteger.max(Number.MAX_SAFE_INTEGER),
    })
    .strict(),
);

export type ExternalAuthInteractiveRequest = z.infer<typeof ExternalAuthInteractiveRequest>;

export const ExternalAuthInteractiveResponse = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      authRunId: primitives.uuid,
      url: boundedHttpUrl,
      expiresAt: primitives.string.datetime({ offset: true }).nullable(),
    })
    .strict(),
);

export type ExternalAuthInteractiveResponse = z.infer<typeof ExternalAuthInteractiveResponse>;

/** Controller-private Kernel/host-adapter command. This crosses only the
 * authenticated API -> browserd control channel; it is not a model tool. */
export const BrowserExternalAuthCommand = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      browserSessionId: primitives.uuid,
      controllerGeneration: opaqueGeneration,
      operationId: primitives.uuid,
      authRunId: primitives.uuid,
      adapterId: boundedOpaqueId,
      connectionId: boundedOpaqueId,
      action: z.enum(["start", "poll", "interactive"]),
    })
    .strict(),
);

export type BrowserExternalAuthCommand = z.infer<typeof BrowserExternalAuthCommand>;

export const BrowserExternalAuthResult = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      state: z.enum(["authenticated", "in_progress", "needs_human", "failed"]),
      externalAction: AuthRunExternalAction.nullable(),
      interactiveUrl: boundedHttpUrl.nullable(),
      failureCode: boundedOpaqueId.nullable(),
      profileLoaded: primitives.boolean,
    })
    .strict()
    .superRefine((result, context) => {
      if ((result.state === "needs_human") !== (result.externalAction !== null)) {
        context.addIssue({
          code: "custom",
          path: ["externalAction"],
          message: "human external-auth state requires an action",
        });
      }
      if ((result.state === "failed") !== (result.failureCode !== null)) {
        context.addIssue({
          code: "custom",
          path: ["failureCode"],
          message: "failed external-auth state requires a failure code",
        });
      }
      if (result.interactiveUrl !== null && result.state !== "needs_human") {
        context.addIssue({
          code: "custom",
          path: ["interactiveUrl"],
          message: "interactive URL requires a human external-auth state",
        });
      }
      if (result.profileLoaded && result.state !== "authenticated") {
        context.addIssue({
          code: "custom",
          path: ["profileLoaded"],
          message: "only authenticated external auth can load a profile",
        });
      }
    }),
);

export type BrowserExternalAuthResult = z.infer<typeof BrowserExternalAuthResult>;

export const VerifyAuthRunRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      operationId: primitives.uuid,
      expectedVersion: primitives.positiveInteger.max(Number.MAX_SAFE_INTEGER),
    })
    .strict(),
);

export type VerifyAuthRunRequest = z.infer<typeof VerifyAuthRunRequest>;
