import {
  type AttemptToolJsonSchema,
  AuthRun,
  AuthRunListResponse,
  AuthRunMutationResponse,
  BrowserIdentity,
  BrowserIdentityListResponse,
  BrowserIdentityMutationResponse,
  BrowserRevisionListResponse,
  BrowserSession,
  BrowserStorageMode,
  ExternalAuthRunRequest,
  ExternalAuthRunResponse,
  type InteractionIntervention,
  InteractionPlacement,
  ReportAuthRunPayload,
  SiteAuthConnection,
  SiteAuthConnectionListResponse,
  StartAuthRunRequest,
  VerifyAuthRunRequest,
} from "@opengeni/contracts";
import { z } from "zod";
import {
  AgentBrowserTarget,
  CompactBrowserObservation,
  CurrentBrowserSessionId,
} from "./browser-pages";

/** browser_open's model view where only private profiles exist. */
export function withoutStorageMode(schema: AttemptToolJsonSchema): AttemptToolJsonSchema {
  const properties = schema.properties as Record<string, unknown> | undefined;
  if (!properties || !("storageMode" in properties)) return schema;
  const { storageMode: _storageMode, ...rest } = properties;
  return { ...schema, properties: rest } as AttemptToolJsonSchema;
}

/** browser_open may name the person's connected Chrome without a profile id;
 * the tool then resolves it (see chooseAttachedProfile). */
export const BrowserOpenPlacement = z.union([
  InteractionPlacement,
  z.object({ kind: z.literal("attached_device") }).strict(),
]);

/** The Chrome profile browser_open chose when the request named none, with the
 * computer it is on (marked when it is the one this session runs on). */
export const AgentAttachedProfile = z
  .object({
    id: z.string().uuid(),
    name: z.string(),
    profileLabel: z.string().optional(),
    machine: z.string().optional(),
    onThisMachine: z.literal(true).optional(),
  })
  .strict();

export const BrowserOpenInput = z
  .object({
    browserSessionId: z.string().uuid().optional(),
    mode: z.enum(["reuse_or_create", "new"]).optional(),
    name: z.string().trim().min(1).max(200).optional(),
    initialUrl: z.string().url().max(16_384).optional(),
    headless: z.boolean().optional(),
    storageMode: BrowserStorageMode.optional(),
    placement: BrowserOpenPlacement.optional(),
    identityId: z.string().uuid().optional(),
    baseRevisionId: z.string().uuid().optional(),
    networkRouteId: z.string().uuid().optional(),
    linkedComputerSessionId: z.string().uuid().optional(),
    includeScreenshot: z.boolean().optional(),
    // Named by the refusal of a browser whose working copy needs adopting
    // (see workingCopyRecoveryError), never needed otherwise.
    adoptWorkingCopy: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .optional(),
  })
  .strict()
  .superRefine((value, context) => {
    if (
      !value.browserSessionId &&
      value.storageMode === "ephemeral_context" &&
      (value.headless !== true ||
        value.identityId ||
        value.baseRevisionId ||
        value.networkRouteId ||
        value.linkedComputerSessionId ||
        (value.placement && value.placement.kind !== "sandbox_group"))
    ) {
      context.addIssue({
        code: "custom",
        path: ["storageMode"],
        message:
          "ephemeral_context requires headless sandbox Chromium without identity, revision, route or Computer",
      });
    }
    if (value.browserSessionId && value.mode === "new") {
      context.addIssue({
        code: "custom",
        path: ["mode"],
        message: "mode=new cannot target an existing BrowserSession",
      });
    }
    if (value.adoptWorkingCopy && !value.browserSessionId) {
      context.addIssue({
        code: "custom",
        path: ["adoptWorkingCopy"],
        message: "adoptWorkingCopy needs the browserSessionId whose working copy it adopts",
      });
    }
    if (
      value.browserSessionId &&
      (value.identityId || value.baseRevisionId || value.networkRouteId || value.placement)
    ) {
      context.addIssue({
        code: "custom",
        path: ["browserSessionId"],
        message: "an existing BrowserSession already has fixed identity and placement",
      });
    }
  });

export const BrowserOpenOutput = z
  .object({
    session: BrowserSession,
    targets: z.array(AgentBrowserTarget),
    otherTabCount: z.number().int().nonnegative().optional(),
    observation: CompactBrowserObservation.optional(),
    attachedProfile: AgentAttachedProfile.optional(),
    otherAttachedProfiles: z.array(AgentAttachedProfile).optional(),
    notice: z.string().optional(),
  })
  .strict();

export const BrowserTabsInput = z.discriminatedUnion("operation", [
  z.object({ operation: z.literal("list"), browserSessionId: CurrentBrowserSessionId }).strict(),
  z
    .object({
      operation: z.literal("open"),
      browserSessionId: CurrentBrowserSessionId,
      url: z.string().url().max(16_384).optional(),
    })
    .strict(),
  z
    .object({
      operation: z.literal("select"),
      browserSessionId: CurrentBrowserSessionId,
      targetId: z.string().min(1).max(512),
    })
    .strict(),
  z
    .object({
      operation: z.literal("close"),
      browserSessionId: CurrentBrowserSessionId,
      targetId: z.string().min(1).max(512),
    })
    .strict(),
]);

export const BrowserAuthInput = z.discriminatedUnion("operation", [
  z
    .object({
      operation: z.literal("list_connections"),
      includeArchived: z.boolean().optional(),
    })
    .strict(),
  z
    .object({
      operation: z.literal("get_connection"),
      siteAuthConnectionId: z.string().uuid(),
    })
    .strict(),
  z
    .object({
      operation: z.literal("list_runs"),
      browserSessionId: z.string().uuid().optional(),
      siteAuthConnectionId: z.string().uuid().optional(),
      includeSettled: z.boolean().optional(),
    })
    .strict(),
  z.object({ operation: z.literal("get_run"), authRunId: z.string().uuid() }).strict(),
  z
    .object({ operation: z.literal("start"), browserSessionId: z.string().uuid() })
    .extend(StartAuthRunRequest.omit({ operationId: true }).shape)
    .strict(),
  ReportAuthRunPayload.safeExtend({
    operation: z.literal("report"),
    browserSessionId: z.string().uuid(),
    authRunId: z.string().uuid(),
  }),
  z
    .object({
      operation: z.literal("advance_external"),
      browserSessionId: z.string().uuid(),
      authRunId: z.string().uuid(),
    })
    .extend(ExternalAuthRunRequest.omit({ operationId: true }).shape)
    .strict(),
  z
    .object({
      operation: z.literal("verify"),
      browserSessionId: z.string().uuid(),
      authRunId: z.string().uuid(),
    })
    .extend(VerifyAuthRunRequest.omit({ operationId: true }).shape)
    .strict(),
]);

export const BrowserAuthOutput = z.discriminatedUnion("operation", [
  z
    .object({
      operation: z.literal("list_connections"),
      result: SiteAuthConnectionListResponse,
    })
    .strict(),
  z
    .object({
      operation: z.literal("get_connection"),
      result: SiteAuthConnection,
    })
    .strict(),
  z.object({ operation: z.literal("list_runs"), result: AuthRunListResponse }).strict(),
  z.object({ operation: z.literal("get_run"), result: AuthRun }).strict(),
  z.object({ operation: z.literal("start"), result: AuthRunMutationResponse }).strict(),
  z.object({ operation: z.literal("report"), result: AuthRunMutationResponse }).strict(),
  z.object({ operation: z.literal("advance_external"), result: ExternalAuthRunResponse }).strict(),
  z.object({ operation: z.literal("verify"), result: AuthRunMutationResponse }).strict(),
]);

export type InteractionInterventionResume = {
  toolCallId: string;
  intervention: z.infer<typeof InteractionIntervention>;
};

export const BrowserPublishInput = z
  .object({
    browserSessionId: z.string().uuid(),
    identityId: z.string().uuid(),
    expectedHeadGeneration: z.number().int().nonnegative(),
    advanceDefault: z.boolean().optional(),
  })
  .strict();

export const BrowserIdentityInput = z
  .discriminatedUnion("operation", [
    z.object({ operation: z.literal("list"), includeArchived: z.boolean().optional() }).strict(),
    z.object({ operation: z.literal("get"), identityId: z.string().uuid() }).strict(),
    z.object({ operation: z.literal("create"), name: z.string().trim().min(1).max(200) }).strict(),
    z
      .object({
        operation: z.literal("update"),
        identityId: z.string().uuid(),
        expectedVersion: z.number().int().positive(),
        name: z.string().trim().min(1).max(200).optional(),
        status: z.enum(["active", "archived"]).optional(),
        defaultRevisionId: z.string().uuid().optional(),
      })
      .strict(),
    z.object({ operation: z.literal("revisions"), identityId: z.string().uuid() }).strict(),
  ])
  .superRefine((value, context) => {
    if (
      value.operation === "update" &&
      value.name === undefined &&
      value.status === undefined &&
      value.defaultRevisionId === undefined
    ) {
      context.addIssue({ code: "custom", message: "browser identity update is empty" });
    }
  });

export const BrowserIdentityOutput = z.discriminatedUnion("operation", [
  z.object({ operation: z.literal("list"), result: BrowserIdentityListResponse }).strict(),
  z.object({ operation: z.literal("get"), result: BrowserIdentity }).strict(),
  z.object({ operation: z.literal("create"), result: BrowserIdentityMutationResponse }).strict(),
  z.object({ operation: z.literal("update"), result: BrowserIdentityMutationResponse }).strict(),
  z.object({ operation: z.literal("revisions"), result: BrowserRevisionListResponse }).strict(),
]);

export const BrowserLifecycleInput = z
  .object({
    browserSessionId: z.string().uuid(),
    action: z.enum(["suspend", "resume", "end"]),
  })
  .strict();
