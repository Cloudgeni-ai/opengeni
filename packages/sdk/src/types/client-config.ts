import type { ProductAccessMode } from "./access";
import type { ClientAgentConfig } from "./agents";
import type { BillingMode } from "./billing";
import type { FirstPartyMcpToolName } from "./first-party-tools";
import type { ClientModel, ReasoningEffort } from "./models";
import type { InferenceFeatureAvailability } from "./organization-policies";
import type { SandboxBackend } from "./sandbox-capabilities";
import type { VoiceInputProviderId } from "./workspaces";

/**
 * How a deployment expects clients to authenticate to it, surfaced so a UI can
 * wire up the right header/cookie without prior knowledge of the host setup.
 * Discriminated on `mode`; `none` is the back-compat default.
 */
export type ClientAuthConfig =
  | { mode: "none" }
  | { mode: "deploymentKey"; headerName: "x-opengeni-access-key" }
  | { mode: "configuredToken"; headerName: "authorization"; scheme: "bearer" }
  | {
      mode: "managedSession";
      session: "cookie";
      /** Defaults to true when omitted by an older deployment. */
      emailVerificationRequired?: boolean;
      /** Configured managed sign-in providers; omitted by older deployments. */
      socialProviders?: ("google" | "github" | "apple" | "microsoft")[];
      /**
       * False while the deployment has paused new account creation; existing
       * accounts can still sign in. Omitted (treat as true) by older deployments.
       */
      newSignupsEnabled?: boolean;
      signupChallengeSiteKey?: string | undefined;
      /** Email sign-in also needs the challenge (same site key); omitted means no. */
      signInChallengeRequired?: boolean | undefined;
      /** Email sign-up for the first account needs the install's setup code; omitted means no. */
      setupCodeRequired?: boolean | undefined;
      /** New accounts are created only with Microsoft sign-in; omitted means no. */
      signUpMicrosoftOnly?: boolean | undefined;
      /** Heedeo signup scoring's browser script; present only while scoring is on. */
      heedeo?: { publishableKey: string; scriptUrl: string } | undefined;
      /** Sign in with a passkey, and add passkeys in Security; omitted (false) by older deployments. */
      passkeySignIn?: boolean;
      /** Create an account with only a name and a passkey; omitted (false) by older deployments. */
      passkeySignUp?: boolean;
    };

// Kept value-identical to @opengeni/contracts and pinned by the SDK contract
// parity suite. The SDK has no runtime dependency on the Zod contracts package.
export const OPENGENI_API_CONTRACT_REVISION = "2026-09-plugins-and-skills-v1" as const;

export const OPENGENI_API_CONTRACT_HEADER = "x-opengeni-api-contract" as const;

/** Bounded request/response identifier shared by browser, ingress, and API diagnostics. */
export const OPENGENI_CORRELATION_HEADER = "x-opengeni-correlation-id" as const;

/**
 * The installed SDK version, sent on every request for server diagnostics. It never
 * changes authorization or compatibility admission.
 */
export const OPENGENI_SDK_VERSION_HEADER = "x-opengeni-sdk-version" as const;

/** JSON content negotiation for the chat projection, using the existing CORS-safe Accept header. */
export const OPENGENI_SESSION_CHAT_ACCEPT = "application/json; opengeni-session=chat" as const;

/**
 * Every request header the SDK's browser clients may send to Opengeni, lower-cased.
 * A host that serves the Opengeni API or its session proxy from a different origin
 * than its web app must allow all of them in `Access-Control-Allow-Headers`;
 * otherwise browser preflights fail and nothing loads. Headers your app adds itself
 * (through the client's `headers` option) need allowing too. The `asUser` and
 * `asService` attribution headers are server-only and deliberately absent.
 */
export const OPENGENI_BROWSER_REQUEST_HEADERS = [
  "accept",
  "authorization",
  "content-type",
  "range",
  // Deployment-key auth mode (`ClientAuth`).
  "x-opengeni-access-key",
  // Browser account session-set mutations.
  "x-opengeni-actor-epoch",
  OPENGENI_API_CONTRACT_HEADER,
  OPENGENI_CORRELATION_HEADER,
  OPENGENI_SDK_VERSION_HEADER,
  "x-opengeni-session-csrf",
  // The chat a session-scoped client acts on (`SESSION_SCOPE_HEADER`).
  "x-opengeni-session-id",
] as const;

/**
 * Public, unauthenticated-by-default client bootstrap config returned by
 * `GET /v1/config/client`: which models + reasoning efforts are exposed, the
 * MCP servers and file-upload limits a composer should offer, and how the
 * deployment expects the client to authenticate. `allowedModels` is kept for
 * back-compat; `models` carries the richer provider-grouped list for a picker.
 */
export type ClientConfig = {
  deploymentRevision: string;
  /**
   * The API's contract revision. Equals `OPENGENI_API_CONTRACT_REVISION` for a
   * `"strict"` client (it throws otherwise); a `"compatible"` client may
   * receive a newer revision from an additive deployment within its major.
   */
  apiContractRevision: string;
  serverVersion?: string | undefined;
  claudeSubscriptionEnabled?: boolean | undefined;
  /** Personal Google sign-in is offered only when explicitly enabled. */
  antigravitySubscriptionEnabled?: boolean | undefined;
  /** Personal Cursor sign-in is offered only when explicitly enabled. */
  cursorSubscriptionEnabled?: boolean | undefined;
  /** Connect provider offers "Claude Code (API key)". Absent when not offered. */
  claudeCodeApiKeyEnabled?: boolean | undefined;
  /**
   * Organization admins may connect Azure OpenAI as this deployment's own
   * Microsoft Entra identity (the operator offers it). Absent otherwise.
   */
  azureOpenAIDeploymentIdentity?: boolean | undefined;
  /** Whether people can connect their own computers; absent on older servers. */
  connectedMachines?: boolean | undefined;
  /**
   * Whether this deployment offers public Skill search and import (skills.sh
   * and GitHub); false when the operator turned it off, absent on older
   * servers (available).
   */
  publicSkillSources?: boolean | undefined;
  /**
   * Whether the API fetches images from other hosts for the console (the image
   * proxy and sidebar link icons); false when the operator turned it off,
   * absent on older servers (available).
   */
  remoteImageFetch?: boolean | undefined;
  /**
   * Whether this deployment can export an editable artifact as an Office file;
   * absent on older servers.
   */
  artifactExport?: boolean | undefined;
  /**
   * Whether people can search the public MCP registry from Capabilities; false
   * when the operator turned it off, absent on older servers (available).
   */
  mcpRegistryDiscovery?: boolean | undefined;
  /**
   * Whether this deployment serves the desktop app downloads and installer at
   * /desktop; false when the operator turned the release lookup off without
   * pinning a version, absent on older servers (available).
   */
  desktopDownloads?: boolean | undefined;
  /**
   * The Chrome extension people add to connect their own Chrome, and its
   * Chrome Web Store page; absent on older servers (Opengeni Browser).
   */
  browserExtension?: { name: string; installUrl: string } | undefined;
  defaultModel: string;
  allowedModels: string[];
  models: ClientModel[];
  defaultReasoningEffort: ReasoningEffort;
  allowedReasoningEfforts: ReasoningEffort[];
  defaultSandboxBackend?: SandboxBackend | undefined;
  mcpServers: { id: string; name: string }[];
  /** Deployment defaults and hard maximum for built-in Opengeni session tools. */
  firstPartyMcpTools?:
    | {
        default: FirstPartyMcpToolName[];
        allowed: FirstPartyMcpToolName[];
      }
    | undefined;
  fileUploads: { enabled: boolean; maxSizeBytes: number };
  /**
   * `false` when a host's session proxy fixes the model policy
   * (`createSessionProxyHandler({ modelSelection: false })`), so UIs hide the
   * model picker; `true` when the host explicitly offers end users model
   * choice (embedded stock UIs then show the picker). Opengeni itself omits it.
   */
  modelSelection?: boolean | undefined;
  /**
   * `false` when a host's session proxy owns chat setup (`createSession`), so
   * the browser cannot add a newly connected capability to a chat and stock
   * conversations leave the agent's capability cards to the host. Opengeni
   * itself omits it.
   */
  chatConnections?: boolean | undefined;
  /** Session proxy sandbox-path download opt-in; absent on native deployments. */
  sandboxFiles?: boolean | undefined;
  /**
   * `false` when the host turns live voice off in the client config it serves,
   * so UIs hide the voice button (this refuses no call: a session proxy does
   * that with `refuse` on the realtime routes); `true` when the host explicitly offers it to end users
   * (embedded stock UIs then show the button). Otherwise absent: availability
   * comes from the workspace's realtime model catalog.
   */
  realtimeVoice?: boolean | undefined;
  /**
   * Session proxy only: the workspace the proxy resolved for this user, so a
   * browser pointed at the proxy (`<OpenGeniChat baseUrl=... />`) needs no
   * workspace id. Absent on native deployments and older proxies.
   */
  workspaceId?: string | undefined;
  /**
   * Session proxy capability for the embedded artifact viewer and inline Site
   * previews; absent on native deployments. The live socket is
   * ticket-authenticated and reached directly; the cache partition identifies
   * the proxied user. `false` when the proxy does not serve artifacts, so
   * stock UIs show Site previews as unavailable instead of failing on click.
   */
  artifacts?:
    | {
        editableLiveUrl: string;
        cachePartition: {
          accountId: string;
          principalId: string;
          authorizationEpoch: string;
        };
      }
    | false
    | undefined;
  /**
   * Session proxy only: whether the browser may start a chat (the proxy has a
   * `createSession` hook). Stock UIs hide "New chat" when `false`; absent on
   * native deployments and older proxies.
   */
  sessionCreation?: boolean | undefined;
  /**
   * Session proxy only: whether users may archive or restore their chats.
   * Stock UIs hide "Archive" when `false`; absent on native deployments.
   */
  archive?: boolean | undefined;
  /** Native browser microphone capture + server-side transcription capability. */
  voiceInput?: ClientVoiceInputConfig | undefined;
  /**
   * Whether the deployment offers the Jev-backed code_search agent tool and
   * what workspaces without their own setting get (`split` = half of sessions).
   */
  codeSearch?: { available: boolean; workspaceDefault: "off" | "on" | "split" } | undefined;
  /**
   * EU-only inference: each model-backed feature's region availability for the
   * caller's workspace. `unavailableReason: "region_restricted"` means the
   * workspace is EU-only and the feature has no EU route here. Absent on older
   * servers.
   */
  inferenceFeatures?: InferenceFeatureAvailability[] | undefined;
  /**
   * Present only when this deployment archives idle sessions: after `idleDays`
   * without activity a session (unless kept live) becomes read-only. That is
   * the deployment's standard; a workspace's own `sessionArchiveIdleDays`
   * setting replaces it, up to `maxIdleDays`. Older servers omit `maxIdleDays`
   * and have no workspace setting.
   */
  sessionArchive?:
    | { enabled: true; idleDays: number; maxIdleDays?: number | undefined }
    | undefined;
  /**
   * Present when the server records and enforces per-task usage limits.
   * `enabled: false` refuses new limits but still enforces and clears existing
   * ones. Omitted by older servers, which ignore `usageLimitMicros`.
   */
  sessionUsageLimits?: { enabled: boolean } | undefined;
  /**
   * Whether automations can have event triggers on this server: event sources,
   * the webhook intake and event runs. Omitted by older servers.
   */
  eventTriggers?: { enabled: boolean } | undefined;
  /**
   * Present on servers that accept `runAs: "workspace"` when a schedule is
   * created. Older servers ignore the field and make the person who saves it
   * the owner, so offer the choice only when this is set.
   */
  scheduledTaskRunAsWorkspace?: true | undefined;
  /** Agent configuration rollout and per-capability availability. */
  agentConfig?: ClientAgentConfig | undefined;
  productAccessMode: ProductAccessMode;
  /** Client-safe hint for whether the console should offer Stripe checkout. */
  billingMode?: BillingMode | undefined;
  managedAuthSessionSetMode: "legacy" | "dual" | "broker";
  auth: ClientAuthConfig;
  /**
   * Product documentation for a console Help link. `null` means the deployment
   * hides the link; absent means a server that predates the field.
   */
  documentationUrl?: string | null | undefined;
  analytics: {
    consentRequired: boolean;
    providers: {
      reo?: { clientId: string } | undefined;
      posthog?: { projectKey: string; host: string } | undefined;
      ga4?: { measurementId: string } | undefined;
    };
  };
  /** Operator-owned legal documents the signed-out console links to, when configured. */
  legal?:
    | {
        privacyPolicyUrl?: string | undefined;
        termsOfServiceUrl?: string | undefined;
      }
    | undefined;
  /** Operator support address the console offers as a mailto link, when configured. */
  supportEmail?: string | undefined;
  // Server-wide hint: does this deployment support Channel-A structured services
  // at all (P4.4). Per-session availability is negotiated on /stream-capabilities;
  // this is the coarse on/off the client uses to decide whether to even attempt
  // the fs/git/terminal panels.
  structuredServices: {
    fileSystem: boolean;
    git: boolean;
    terminalEvents: boolean;
  };
};

/** Client-safe voice-input capability projection. */
export type ClientVoiceInputConfig = {
  available: boolean;
  providers?: VoiceInputProviderId[] | undefined;
  /** Every model a dictation may name, of each ready provider. */
  models?: DictationModelOption[] | undefined;
  maxDurationSeconds: number;
  maxSizeBytes: number;
  acceptedMimeTypes: string[];
  resumable?: ClientResumableVoiceInputConfig | undefined;
};

/** A model a dictation can name, such as for one desktop dictation shortcut. */
export type DictationModelOption = {
  providerId: VoiceInputProviderId;
  providerName: string;
  model: string;
  name: string;
};

export type ClientResumableVoiceInputConfig = {
  maxDurationSeconds: number;
  maxSizeBytes: number;
  maxChunkSizeBytes: number;
  providerSegmentSeconds: number;
};

/** Response from POST /v1/workspaces/:workspaceId/transcriptions. */
export type TranscribeAudioResponse = {
  text: string;
  languages: string[];
};
