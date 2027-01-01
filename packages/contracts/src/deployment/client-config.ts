import { z } from "zod";
import * as primitives from "../primitives";
import { BillingMode, ProductAccessMode } from "../access/deployment-modes";
import { ClientAgentConfig } from "../agent-config/config";
import { InferenceFeatureAvailability } from "../inference-residency";
import { defineModelContractSchema } from "../models/capabilities";
import { ClientModel, ModelAvailabilityV1 } from "../models/catalog";
import { ReasoningEffort } from "../reasoning-effort";
import { SandboxBackend } from "../sandbox/backends";
import {
  DEFAULT_FIRST_PARTY_MCP_TOOLS,
  FIRST_PARTY_MCP_TOOL_NAMES,
  FirstPartyMcpToolName,
} from "../tools/first-party-tools";
import {
  ClientVoiceInputConfig,
  VOICE_INPUT_ACCEPTED_MIME_TYPES,
  VOICE_INPUT_MAX_DURATION_SECONDS,
  VOICE_INPUT_MAX_SIZE_BYTES,
} from "../voice/dictation";
import { ClientAuthConfig, ClientSitesConfig } from "./sites-and-auth";

/**
 * Exact public HTTP protocol revision spoken by this release train.
 *
 * This is deliberately independent from a deployment SHA: API and web may roll
 * at different instants, while incompatible request shapes must never cross
 * that rollout boundary. Mutating clients send this value in
 * `x-opengeni-api-contract`; the API rejects any other value before routing.
 */
export const OPENGENI_API_CONTRACT_REVISION = "2026-09-plugins-and-skills-v1" as const;

export const OPENGENI_API_CONTRACT_HEADER = "x-opengeni-api-contract" as const;

/** Bounded request/response identifier shared by browser, ingress, and API diagnostics. */
export const OPENGENI_CORRELATION_HEADER = "x-opengeni-correlation-id" as const;

/** Public Opengeni documentation linked from the web console's Help menu by default. */
export const DEFAULT_OPENGENI_DOCUMENTATION_URL = "https://docs.opengeni.ai" as const;

/** An absolute http(s) URL the console may render as a plain link. */
const ClientLegalDocumentUrl = /* @__PURE__ */ defineModelContractSchema(() =>
  z
    .string()
    .url()
    .max(2_048)
    .refine((value) => /^https?:\/\//iu.test(value), "must be an http(s) URL"),
);

export const ClientConfig = /* @__PURE__ */ defineModelContractSchema(() =>
  z.object({
    deploymentRevision: primitives.string,
    apiContractRevision: z.literal(OPENGENI_API_CONTRACT_REVISION),
    // Release-train version of the server (absent on dev/source builds). The
    // compatibility policy lives in docs/architecture.md — clients within the
    // same major are supported; evolution is additive within a major.
    serverVersion: z.string().optional(),
    claudeSubscriptionEnabled: primitives.optionalBoolean,
    antigravitySubscriptionEnabled: primitives.optionalBoolean,
    cursorSubscriptionEnabled: primitives.optionalBoolean,
    // Whether Connect provider offers "Claude Code (API key)". Absent on older
    // servers and when not offered.
    claudeCodeApiKeyEnabled: primitives.optionalBoolean,
    // Whether organization admins may connect Azure OpenAI as this
    // deployment's own Microsoft Entra identity (the operator offers it).
    // Absent on older servers and when not offered.
    azureOpenAIDeploymentIdentity: primitives.optionalBoolean,
    // Whether people can connect their own computers to this deployment. Absent
    // on older servers: clients then treat it as unknown.
    connectedMachines: primitives.optionalBoolean,
    // Console agents (organization agents) are on for the caller's organization.
    // Absent on older servers and when off.
    orgAgents: primitives.optionalBoolean,
    // Whether this deployment can export an editable artifact as an Office
    // file (it runs the artifact materializer). Absent on older servers:
    // clients then treat it as unknown.
    artifactExport: primitives.optionalBoolean,
    // Whether this deployment lets people search the public MCP registry from
    // Capabilities. False when the operator turned it off; absent on older
    // servers: clients then treat it as available.
    mcpRegistryDiscovery: primitives.optionalBoolean,
    // Whether this deployment serves the desktop app at /desktop. False when
    // the operator turned the release lookup off without pinning a version;
    // absent on older servers: clients then treat it as available.
    desktopDownloads: primitives.optionalBoolean,
    // The Chrome extension people add to connect their own Chrome, and its
    // Chrome Web Store page. Absent on older servers: Opengeni Browser.
    browserExtension: z
      .object({ name: primitives.string, installUrl: z.string().url() })
      .optional(),
    // Whether this deployment offers public Skill search and import
    // (skills.sh and GitHub). False when the operator turned it off; absent
    // on older servers: clients then treat it as available.
    publicSkillSources: primitives.optionalBoolean,
    // Whether the API fetches images from other hosts for the console (the
    // image proxy and sidebar link icons). False when the operator turned it
    // off: clients show their own fallback instead of asking. Absent on older
    // servers: clients then treat it as available.
    remoteImageFetch: primitives.optionalBoolean,
    defaultModel: primitives.string,
    // Legacy parsers require a nonempty list. If models is empty, this contains
    // only the explicitly unavailable legacyModelFallback hint, not admission.
    allowedModels: z.array(primitives.string).min(1),
    // Richer model list (provider-grouped) for the picker. Defaults to [] for
    // back-compat: callers that only read allowedModels are unaffected.
    models: z.array(ClientModel).default([]),
    /** Only present when no model is admitted; preserves older min(1) parsers. */
    legacyModelFallback: z
      .object({
        id: primitives.string,
        availability: ModelAvailabilityV1.extend({
          status: z.literal("unavailable"),
          selectable: z.literal(false),
        }),
      })
      .optional(),
    defaultReasoningEffort: ReasoningEffort,
    allowedReasoningEfforts: z.array(ReasoningEffort).min(1),
    // Client-safe execution default. The schedule editor uses this to avoid
    // presenting a targetless "managed" choice on self-hosted deployments.
    defaultSandboxBackend: SandboxBackend.default("modal"),
    mcpServers: z
      .array(
        z.object({
          id: primitives.string,
          name: primitives.string,
        }),
      )
      .default([]),
    firstPartyMcpTools: z
      .object({
        default: z.array(FirstPartyMcpToolName),
        allowed: z.array(FirstPartyMcpToolName),
      })
      .default({
        default: [...DEFAULT_FIRST_PARTY_MCP_TOOLS],
        allowed: [...FIRST_PARTY_MCP_TOOL_NAMES],
      }),
    fileUploads: z.object({
      enabled: primitives.boolean,
      maxSizeBytes: primitives.positiveInteger,
    }),
    /** Session proxy capability; absent on native deployments. */
    sandboxFiles: primitives.optionalBoolean,
    /**
     * Session proxy capability for the embedded artifact viewer; absent on
     * native deployments. The live socket is ticket-authenticated and reached
     * directly; the cache partition identifies the proxied user.
     */
    artifacts: z
      .object({
        editableLiveUrl: z.string().url().max(2_048),
        cachePartition: z
          .object({
            accountId: z.string().min(1).max(256),
            principalId: z.string().min(1).max(256),
            authorizationEpoch: z.string().min(1).max(256),
          })
          .strict(),
      })
      .strict()
      .optional(),
    // Native voice-input capability. Provider/model/credentials stay server-private;
    // clients only learn whether a deployment can transcribe and the hard ceilings.
    voiceInput: ClientVoiceInputConfig.default({
      available: false,
      maxDurationSeconds: VOICE_INPUT_MAX_DURATION_SECONDS,
      maxSizeBytes: VOICE_INPUT_MAX_SIZE_BYTES,
      acceptedMimeTypes: [...VOICE_INPUT_ACCEPTED_MIME_TYPES],
    }),
    // Agent configuration: per-capability availability. `enabled` and
    // `defaultForNewSessions` are deprecated; current servers report `true`.
    agentConfig: ClientAgentConfig.default({
      enabled: false,
      defaultForNewSessions: false,
      capabilities: [],
    }),
    /**
     * Idle-session archive, present only when this deployment archives idle
     * sessions. `idleDays` is the deployment's standard; a workspace may set its
     * own time (`settings.sessionArchiveIdleDays`) up to `maxIdleDays`. Resolve
     * a workspace's time with `resolveWorkspaceSessionArchiveIdleDays`. Older
     * servers omit `maxIdleDays` and have no workspace setting.
     */
    sessionArchive: z
      .object({
        enabled: z.literal(true),
        idleDays: primitives.positiveInteger,
        maxIdleDays: primitives.positiveInteger.optional(),
      })
      .optional(),
    /**
     * Present when this server records and enforces per-task usage limits.
     * `enabled` is the producer gate: when false, new non-null limits are
     * refused while existing limits are still enforced and can be cleared.
     * Omitted by older servers, which ignore `usageLimitMicros` on create.
     */
    sessionUsageLimits: z.object({ enabled: primitives.boolean }).strict().optional(),
    /**
     * Whether automations can have event triggers on this server: event
     * sources, the webhook intake and event runs. Omitted by older servers.
     */
    eventTriggers: z.object({ enabled: z.boolean() }).strict().optional(),
    /**
     * Present on servers that accept `runAs: "workspace"` when a schedule is
     * created. Omitted by older servers, which ignore the field and make the
     * person who saves it the owner, so clients offer the choice only here.
     */
    scheduledTaskRunAsWorkspace: z.literal(true).optional(),
    // Whether this deployment offers the Jev-backed code_search agent tool and
    // whether workspaces without their own setting get it.
    codeSearch: z
      .object({ available: primitives.boolean, workspaceDefault: z.enum(["off", "on", "split"]) })
      .default({ available: false, workspaceDefault: "off" }),
    // EU-only inference: each model-backed side feature's region availability
    // for the caller's workspace. `unavailableReason: "region_restricted"`
    // means the workspace is EU-only and the feature has no EU route here;
    // show "Not supported in EU". Absent on older servers.
    inferenceFeatures: z.array(InferenceFeatureAvailability).optional(),
    productAccessMode: ProductAccessMode,
    billingMode: BillingMode.default("disabled"),
    // Safe rollout discriminator: the browser only mounts the optional
    // @opengeni/sdk/accounts controller when this is dual or broker.
    managedAuthSessionSetMode: z.enum(["legacy", "dual", "broker"]).default("legacy"),
    auth: ClientAuthConfig.default({ mode: "none" }),
    // Product documentation the console links from its Help menu. The API
    // always sends it: DEFAULT_OPENGENI_DOCUMENTATION_URL unless operators
    // point it elsewhere or hide it (null) with OPENGENI_DOCUMENTATION_URL.
    // Parsing adds no default, so an absent field still means a server that
    // predates it and clients show no link rather than guessing.
    documentationUrl: z
      .url({ protocol: /^https?$/u })
      .nullable()
      .optional(),
    analytics: z
      .object({
        consentRequired: primitives.boolean,
        providers: z.object({
          reo: z
            .object({
              clientId: z
                .string()
                .max(128)
                .regex(/^[A-Za-z0-9_-]+$/u),
            })
            .optional(),
          posthog: z
            .object({
              projectKey: z.string().min(1).max(256),
              host: z.string().url().max(2_048),
            })
            .optional(),
          ga4: z
            .object({
              measurementId: z
                .string()
                .max(32)
                .regex(/^G-[A-Z0-9]+$/u),
            })
            .optional(),
        }),
      })
      .default({ consentRequired: true, providers: {} }),
    // Operator-owned legal documents the signed-out console links to. Absent or
    // empty on self-hosted deployments unless their operator configures them.
    legal: z
      .object({
        privacyPolicyUrl: ClientLegalDocumentUrl.optional(),
        termsOfServiceUrl: ClientLegalDocumentUrl.optional(),
      })
      .optional(),
    // Operator support address the console offers as a mailto link. Absent
    // unless the operator configures one.
    supportEmail: z.string().email().max(254).optional(),
    // Server-wide hint: does this deployment support Channel-A structured services
    // at all (P4.4). Per-session availability is negotiated on /stream-capabilities
    // (it depends on the session's pinned backend); this is the coarse on/off the
    // client uses to decide whether to even attempt the fs/git/terminal panels.
    structuredServices: z
      .object({
        fileSystem: primitives.boolean,
        git: primitives.boolean,
        terminalEvents: primitives.boolean,
      })
      .default({ fileSystem: false, git: false, terminalEvents: false }),
    // Published Sites on this deployment (OPENGENI_SITES_*): null when
    // publishing is off; absent from servers that predate published Sites.
    sites: ClientSitesConfig.nullable().optional(),
  }),
);

export type ClientConfig = z.infer<typeof ClientConfig>;
