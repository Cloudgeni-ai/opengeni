import type { WorkspaceTranscriptionPolicy } from "./transcription";
import type { BillingCreditNotification } from "@opengeni/contracts/billing-credit-notifications";
import type { SessionUsageLimit } from "@opengeni/contracts/session-usage-limits";
import type { SessionActivity } from "@opengeni/contracts/session-activity";
export type {
  SessionUsageLimit,
  SessionUsageLimitHistory,
  SessionUsageLimitReachedRefusal,
  SessionUsageLimitStatus,
  SetSessionUsageLimitRequest,
} from "@opengeni/contracts/session-usage-limits";
export type {
  InsightsUsageRange,
  InsightsUsageGroupBy,
  InsightsUsagePayer,
  InsightsUsageSource,
  InsightsUsageTokens,
  InsightsUsageClassMicros,
  InsightsUsageMeasures,
  InsightsUsageScope,
  InsightsUsageGroup,
  InsightsUsageSeriesPoint,
  InsightsUsageFacets,
  InsightsUsageResponse,
  InsightsCall,
  InsightsCallsResponse,
  InsightsUsageWindowOptions,
  WorkspaceInsightsUsageOptions,
  OrganizationInsightsUsageOptions,
  WorkspaceInsightsCallsOptions,
  OrganizationInsightsCallsOptions,
  InsightsCallsScope,
} from "./insights-usage";
import type {
  ClientModelResidencyV1,
  ScheduledTaskEvents,
  ScheduledTaskEventsInput,
  ScheduledTaskRunEventOccurrence,
  ScheduledTaskSkill,
  SessionAutomationWaitSummary,
  SessionAvatar,
} from "@opengeni/contracts";
export type { SessionAvatar, SessionAvatarIcon } from "@opengeni/contracts";
export type { ScheduledTaskSkill } from "@opengeni/contracts";
export type {
  McpElicitationAnswer,
  McpElicitationApprovalRequest,
  McpElicitationContent,
  McpElicitationField,
  McpElicitationRequestedSchema,
  McpElicitationValue,
} from "@opengeni/contracts";
import type { McpElicitationApprovalRequest, McpElicitationContent } from "@opengeni/contracts";
import type { AppSyncPaging, AppSyncTableTarget } from "@opengeni/contracts";
export type {
  ClaudeSubscriptionOAuthStartResponse,
  ClaudeSubscriptionOAuthCompleteRequest,
  ClaudeSubscriptionOAuthCompleteResponse,
} from "@opengeni/contracts";
export type {
  SessionMessageSearchRequest,
  SessionMessageSearchMatch,
  SessionMessageSearchResponse,
  SessionMessagePreview,
  SessionMessagePreviewReference,
} from "./session-message-search";

export type BundledSkillId =
  | "builtin:opengeni-help"
  | "builtin:opengeni-client"
  | "builtin:visualize"
  | "builtin:document-parsing"
  | "builtin:code-review"
  | "builtin:skill-management"
  | "builtin:projects"
  | "builtin:schedules"
  | "builtin:event-triggers"
  | "builtin:documents"
  | "builtin:spreadsheets"
  | "builtin:presentations"
  | "builtin:sites"
  | "builtin:video-generation"
  | "builtin:secrets"
  | "builtin:agents"
  | LegacyBundledSkillId;
/**
 * @deprecated Renamed to the neutral ids above; still accepted and resolved to them.
 */
export type LegacyBundledSkillId =
  | "builtin:opengeni-visualize"
  | "builtin:opengeni-skills"
  | "builtin:opengeni-projects"
  | "builtin:opengeni-schedules"
  | "builtin:opengeni-documents"
  | "builtin:opengeni-spreadsheets"
  | "builtin:opengeni-presentations"
  | "builtin:opengeni-sites"
  | "builtin:opengeni-video-generation"
  | "builtin:opengeni-secrets";

// Hand-written mirrors of the public wire shapes in `@opengeni/contracts`.
// Ordinary SDK entries stay framework-agnostic and do not import the contracts
// runtime; `test/contract-parity.test.ts` pins these types to the contracts
// package so drift fails the gate instead of shipping.

export type CodexRealtimeWebrtcVersion = "v3";
export type CodexRealtimeVoice =
  | "juniper"
  | "maple"
  | "spruce"
  | "ember"
  | "vale"
  | "breeze"
  | "arbor"
  | "sol"
  | "cove";

export type CodexRealtimeWebrtcRequest = {
  realtimeId: string;
  operationId: string;
  browserInstanceId: string;
  ownerKey: string;
  expectedVersion: number;
  expectedConnectionEpoch: number;
  rotate: boolean;
  browserActivation?: "required" | undefined;
  sdp: string;
  version: CodexRealtimeWebrtcVersion;
  instructions?: string | undefined;
  voice?: CodexRealtimeVoice | undefined;
  /**
   * The id of the events data channel the offer pre-negotiated, for models
   * whose catalog entry has `capabilities.preNegotiatedDataChannel`.
   */
  dataChannelId?: number | undefined;
  /**
   * A connection this offer prepared in advance, for models whose catalog
   * entry has `capabilities.instantConnect`. The server answers with it when
   * it still matches the call, and negotiates as usual otherwise.
   */
  connectionTicket?: string | undefined;
};

export type CodexRealtimeWebrtcResponse = {
  sdp: string;
  version: CodexRealtimeWebrtcVersion;
  model: CodexRealtimeWebrtcModel;
  connectionId: string;
  connectionEpoch: number;
  startupFenceSequence: number;
  modeVersion: number;
  replay: boolean;
  /** True when the answer came from a connection prepared before the call started. */
  preparedConnection?: boolean | undefined;
};

/**
 * Prepare a WebRTC connection for a call the caller is likely to start, or
 * refresh one with `ticket`. Nothing starts or is billed until the call
 * starts with the returned ticket as `connectionTicket`.
 */
export type PrepareSessionRealtimeConnectionRequest = {
  model: SessionRealtimeModel;
  /** The local offer the call will start with. */
  sdp: string;
  dataChannelId?: number | undefined;
  /** The connection to refresh; it must have been prepared for this same offer. */
  ticket?: string | undefined;
};

export type PrepareSessionRealtimeConnectionResponse = {
  /** Opaque; pass it as `connectionTicket` when the call starts, or as `ticket` to refresh. */
  ticket: string;
  /** When the prepared connection expires unless refreshed (ISO 8601). */
  expiresAt: string;
};

/** Voice models that negotiate a WebRTC connection through the Opengeni API. */
export type CodexRealtimeWebrtcModel =
  | "gpt-live-1-boulder-alpha"
  | "opengeni-azure/gpt-live-1"
  | "opengeni-openai/gpt-live-1.2"
  | "opengeni-openai/gpt-live-1.1"
  | "workspace-openai/gpt-live-1.2"
  | "workspace-openai/gpt-live-1.1";

export type SessionRealtimeWebsocketRequest = {
  realtimeId: string;
  operationId: string;
  browserInstanceId: string;
  ownerKey: string;
  expectedVersion: number;
  expectedConnectionEpoch: number;
  rotate: boolean;
  /**
   * BCP 47 tag of the language the person speaks, for example `nb-NO`.
   * Providers that need a fixed conversation language use it; the others
   * detect the spoken language themselves.
   */
  language?: string | undefined;
  /**
   * Voice settings for this connection. Each set field overrides the
   * workspace's saved settings for the model; `voiceSettings.language` also
   * overrides `language`.
   */
  voiceSettings?: RealtimeVoiceSettings | undefined;
};
/** @deprecated Use SessionRealtimeWebsocketRequest. */
export type GatewayRealtimeConnectRequest = SessionRealtimeWebsocketRequest;

export type SessionRealtimeWebsocketInitialItem = {
  role: "user" | "developer" | "assistant";
  text: string;
};
/** @deprecated Use SessionRealtimeWebsocketInitialItem. */
export type GatewayRealtimeInitialItem = SessionRealtimeWebsocketInitialItem;

/**
 * Wire protocol of a realtime WebSocket provider: the OpenAI Realtime protocol
 * (also spoken by xAI and ElevenLabs) or the AI Gateway's normalized protocol.
 */
export type RealtimeWebsocketProtocol = "openai" | "ai-gateway";

export type SessionRealtimeWebsocketResponse = {
  protocol: RealtimeWebsocketProtocol;
  /** WebSocket subprotocols to open the socket with; one carries the client secret. */
  protocols: string[];
  /** First client event to send once the socket opens; null when the mint configured it. */
  sessionUpdate: Record<string, unknown> | null;
  token: string;
  url: string;
  upstreamModelId: string;
  expiresAt: number | null;
  connectionId: string;
  connectionEpoch: number;
  startupFenceSequence: number;
  modeVersion: number;
  /**
   * @deprecated Always empty: the prior conversation travels in the
   * provider's session instructions. Kept for clients of earlier releases.
   */
  initialItems: SessionRealtimeWebsocketInitialItem[];
  instructions: string;
  /**
   * Assistant transcripts carry inline delivery tags such as `[calm]`, which
   * are spoken as tone, not words; clients drop them from transcripts.
   */
  transcriptAudioTags?: boolean | undefined;
  replay: false;
};
/** @deprecated Use SessionRealtimeWebsocketResponse. */
export type GatewayRealtimeConnectResponse = SessionRealtimeWebsocketResponse;

export type ToolGatewayIdentity = {
  serverId: string;
  toolName: string;
};

export type ToolGatewayCatalogEntry = {
  identity: ToolGatewayIdentity;
  modelName: string;
  codemodePath: string[];
  title?: string | undefined;
  description?: string | undefined;
  inputSchema: Record<string, unknown>;
  outputSchema?: Record<string, unknown> | undefined;
  annotations?: Record<string, unknown> | undefined;
  icons?: Array<Record<string, unknown>> | undefined;
  source: "opengeni" | "files" | "docs" | "mcp" | "codex_apps" | "interaction";
  approval: "none" | "human" | "policy";
  /** The effective permission from tool settings, for a connection-backed tool. */
  permission?: { decision: "allow" | "ask" | "block"; fromSetting: boolean };
};

export type ToolGatewayCatalog = {
  version: 1;
  accountId: string;
  workspaceId: string;
  generation: number;
  digest: string;
  createdAt: string;
  entries: ToolGatewayCatalogEntry[];
};

export type ToolGatewayResult = {
  content: Array<{ type: string; [key: string]: unknown }>;
  structuredContent?: Record<string, unknown> | undefined;
  isError?: boolean | undefined;
  _meta?: Record<string, unknown> | undefined;
  [key: string]: unknown;
};

export type ToolGatewayCallRequest = {
  operationId?: string | undefined;
  catalogDigest: string;
  identity: ToolGatewayIdentity;
  arguments: Record<string, unknown>;
  siteArtifactId?: string | undefined;
  siteVersionId?: string | undefined;
  approvalToken?: string | undefined;
};

export type ToolGatewayApprovalRequest = {
  operationId: string;
  catalogDigest: string;
  identity: ToolGatewayIdentity;
  arguments: Record<string, unknown>;
};

export type ToolGatewayApprovalResponse = {
  operationId: string;
  catalogDigest: string;
  identity: ToolGatewayIdentity;
  approvalToken: string;
  expiresAt: string;
};

export type ToolGatewayCallResponse = {
  operationId: string;
  catalogDigest: string;
  result: ToolGatewayResult;
};

export type ToolGatewayTarget = { identity: ToolGatewayIdentity } | { path: string[] };
export type ToolGatewayResolvedTool = {
  version: 1;
  definitionDigest: string;
  entry: ToolGatewayCatalogEntry;
};
export type ToolGatewayResolveRequest = {
  target: ToolGatewayTarget;
  siteArtifactId?: string;
  siteVersionId?: string;
};
export type ToolGatewayInvokeRequest = ToolGatewayResolveRequest & {
  operationId: string;
  arguments: Record<string, unknown>;
  expectedDefinitionDigest?: string;
  approvalToken?: string;
};
export type ToolGatewayInvokeResponse = {
  operationId: string;
  tool: ToolGatewayResolvedTool;
  result: ToolGatewayResult;
};
export type ToolGatewayTargetApprovalRequest = {
  identity: ToolGatewayIdentity;
  operationId: string;
  arguments: Record<string, unknown>;
  expectedDefinitionDigest: string;
  /** "Always allow for this Site" (this person, this Site, this tool and connection). Site context only. */
  rememberForSite?: boolean;
  siteArtifactId?: string;
  siteVersionId?: string;
};
export type ToolGatewayTargetApprovalResponse = {
  bindingVersion: 2;
  operationId: string;
  tool: ToolGatewayResolvedTool;
  approvalToken: string;
  expiresAt: string;
};
/** The viewer's own accounts for a Site's declared tool (host code only). */
export type ToolGatewaySiteConsentRequest = {
  identity: ToolGatewayIdentity;
  siteArtifactId: string;
  siteVersionId: string;
  /** The exact arguments, to review what the call would do on the selected account. */
  arguments?: Record<string, unknown>;
};
export type ToolGatewaySiteConsentAccount = {
  identity: ToolGatewayIdentity;
  connector: string;
  account: string;
  /** The viewer's own connection behind the route, for reconnecting it. */
  connectionId?: string;
  /** The catalog capability that reconnects it, when there is one. */
  capabilityId?: string | null;
  /** The connection is shared with the workspace rather than the viewer's own. */
  shared?: boolean;
};
/** The provider's own reading of the call (for Gmail, the message as it would be sent). */
export type ToolGatewaySiteConsentReview = {
  kind: "generic" | "gmail";
  email?: {
    from: string;
    to: string;
    cc: string;
    bcc: string;
    subject: string;
    attachments: number;
  };
};
export type ToolGatewaySiteConsentResponse = {
  version: 1;
  accounts: ToolGatewaySiteConsentAccount[];
  selected: ToolGatewayIdentity | null;
  review: ToolGatewaySiteConsentReview | null;
  connect: { capabilityId: string | null; name: string; providerDomain: string } | null;
};
/**
 * What the current viewer can do with a Site's declared tool, asked before
 * anything runs. Advisory: every call is still checked in full.
 *
 * - `ready`: it runs when called (`confirm` says whether it may still ask).
 * - `confirm`: it runs after the viewer confirms in the Opengeni frame.
 * - `choose_account`: the viewer picks one of several accounts in the frame.
 * - `connect`: the viewer has no account for it yet; the frame offers Connect.
 * - `reconnect`: the viewer's account for it must sign in again.
 * - `grant`: the viewer's account must allow more access (`scopes`) first.
 * - `blocked`: tool permissions block it on this account.
 * - `open_in_opengeni`: it needs the viewer in Opengeni (a published address has no frame).
 * - `unavailable`: it can't run for this viewer on this Site; `unavailableReason`
 *   `account` means the connected account can't run it, whatever it signs in with.
 */
export type ToolGatewaySiteReadinessState =
  | "ready"
  | "confirm"
  | "choose_account"
  | "connect"
  | "reconnect"
  | "grant"
  | "blocked"
  | "open_in_opengeni"
  | "unavailable";
export type ToolGatewaySiteReadinessTool = {
  /** The target as it was asked for. */
  target: ToolGatewayTarget;
  state: ToolGatewaySiteReadinessState;
  /**
   * Whether a call asks first: `never`, `always`, `remembered` (the viewer
   * chose "Always allow" for it on this Site) or `maybe` (it depends on the
   * call or on the provider).
   */
  confirm: "never" | "always" | "remembered" | "maybe";
  /** The account it runs as, when one is known. */
  runsAs: { connector: string; account: string; shared: boolean } | null;
  /** The connector it uses ("Gmail"), when it uses one. */
  connector: string | null;
  /** The access a `grant` asks the account for. */
  scopes?: string[];
  /** `account`: the connected account can't run it (its access is fixed). */
  unavailableReason?: "account";
};
export type ToolGatewaySiteReadinessRequest = {
  targets: ToolGatewayTarget[];
  siteArtifactId: string;
  siteVersionId: string;
};
export type ToolGatewaySiteReadinessResponse = {
  version: 1;
  /** One entry per requested target, in order. */
  tools: ToolGatewaySiteReadinessTool[];
};
/**
 * One item of an App's (Site's) connect card: a connector the viewer has no
 * account for yet (`connect`), or an account of theirs that must sign in
 * again or allow more access (`reconnect`). Host data: Site code receives
 * `OpenGeniSiteConnectionNeed` instead, without ids or addresses.
 */
export type ToolGatewaySiteSetupItem = {
  /** Stable for this viewer, connector and account (the card's dismissal key). */
  key: string;
  action: "connect" | "reconnect";
  connector: string;
  capabilityId: string | null;
  connectionId: string | null;
  account: string | null;
  shared: boolean;
  /**
   * Set on `connect` when the connector takes an API key, not a sign-in: the
   * workspace connects it once with a shared key from a vault. `add`: the
   * viewer is a workspace admin and can add it; `ask_admin`: they can't, so
   * the item only says to ask one.
   */
  sharedKey?: "add" | "ask_admin";
  /** The App's declared tools that wait on it. */
  tools: ToolGatewayIdentity[];
  /** On a published App: the App in Opengeni with this connect dialog open. */
  openUrl: string | null;
};
export type ToolGatewaySiteSetupRequest = { siteArtifactId: string; siteVersionId: string };
export type ToolGatewaySiteSetupResponse = { version: 1; items: ToolGatewaySiteSetupItem[] };
/** Remove every "Always allow for this Site" choice the caller made on one Site (host code only). */
export type ToolGatewaySiteAllowancesResetRequest = {
  siteArtifactId: string;
  siteVersionId: string;
};
export type ToolGatewaySiteAllowancesResetResponse = { version: 1; removed: number };
export type ToolGatewayManifestRequest = {
  identities: ToolGatewayIdentity[];
  siteArtifactId?: string;
  siteVersionId?: string;
};
export type ToolGatewayManifestResponse = {
  version: 1;
  digest: string;
  tools: ToolGatewayResolvedTool[];
};

export type ToolGatewayDeclarationsResponse = {
  catalogDigest: string;
  moduleSpecifier: string;
  source: string;
};

export type ActivateCodexRealtimeConnectionRequest = {
  operationId: string;
  browserInstanceId: string;
  ownerKey: string;
  connectionEpoch: number;
  expectedVersion: number;
  expectedConnectionEpoch: number;
};

export type SessionRealtimeLedgerDirection = "provider_in" | "provider_out";
export type SessionRealtimeLedgerKind =
  | "user_transcript"
  | "assistant_transcript"
  | "delegation_call"
  | "delegation_progress"
  | "delegation_result"
  | "interruption"
  | "session_update"
  | "error";

export type SessionRealtimeLedgerEntry = {
  id: string;
  realtimeId: string;
  operationId: string;
  connectionEpoch: number;
  sequence: number;
  direction: SessionRealtimeLedgerDirection;
  kind: SessionRealtimeLedgerKind;
  role: "user" | "assistant" | null;
  providerEventId: string | null;
  delegationItemId: string | null;
  sourceUpdateId: string | null;
  historyItemId: string | null;
  turnId: string | null;
  text: string | null;
  payload: Record<string, unknown>;
  clientAckedAt: string | null;
  providerAckedAt: string | null;
  createdAt: string;
  updatedAt: string;
};

export type SessionRealtimeInboundEntry = {
  operationId: string;
  kind: Exclude<
    SessionRealtimeLedgerKind,
    "delegation_progress" | "delegation_result" | "session_update"
  >;
  role?: "user" | "assistant" | null | undefined;
  providerEventId?: string | null | undefined;
  delegationItemId?: string | null | undefined;
  text?: string | null | undefined;
  payload?: Record<string, unknown> | undefined;
  /** Model-visible application context attached to this exact realtime message. */
  modelContext?: string | undefined;
};

export type SyncSessionRealtimeLedgerRequest = {
  browserInstanceId: string;
  ownerKey: string;
  expectedVersion: number;
  connectionId: string;
  connectionEpoch: number;
  entries?: SessionRealtimeInboundEntry[] | undefined;
  clientAckThroughSequence?: number | null | undefined;
  providerAckSequences?: number[] | undefined;
  providerStarted?:
    | { providerSessionId: string; providerEventId?: string | null | undefined }
    | undefined;
};

export type SyncSessionRealtimeLedgerResponse = {
  accepted: Array<{ entry: SessionRealtimeLedgerEntry; replay: boolean }>;
  outbound: SessionRealtimeLedgerEntry[];
};

export type SessionRealtimeModel =
  | "opengeni-azure/gpt-live-1"
  | "gpt-live-1-boulder-alpha"
  | "opengeni-openai/gpt-live-1.2"
  | "opengeni-openai/gpt-live-1.1"
  | "workspace-openai/gpt-live-1.2"
  | "workspace-openai/gpt-live-1.1"
  | "supergrok/grok-voice-think-fast-2.0"
  | "opengeni-gateway/openai/gpt-realtime-2.1"
  | "opengeni-gateway/openai/gpt-realtime-mini"
  | "opengeni-gateway/xai/grok-voice-think-fast-2.0"
  | "workspace-gateway/openai/gpt-realtime-2.1"
  | "workspace-gateway/openai/gpt-realtime-mini"
  | "workspace-gateway/xai/grok-voice-think-fast-2.0"
  | "workspace-elevenlabs/eleven_realtime_v1_max"
  | "workspace-elevenlabs/eleven_realtime_v1_mini";

export type WorkspaceRealtimeModelCatalogItem = {
  /** This server can hold an incoming connection until Answer. Requires a gated audio device. */
  incomingPreparation?: boolean | undefined;
  id: SessionRealtimeModel;
  label: string;
  provider:
    | "OpenGeni"
    | "Connected Codex"
    | "Connected SuperGrok"
    | "Your Gateway"
    | "Your ElevenLabs"
    | "Your OpenAI";
  description: string;
  available: boolean;
  unavailableReason: string | null;
  /** Machine-readable reason when unavailable, e.g. `insufficient_credits`. */
  unavailableCode?: string | null | undefined;
  recommended: boolean;
  /**
   * Languages a conversation with this model can be set to, as the provider's
   * language codes. Absent when the model detects the spoken language itself.
   */
  languages?: string[] | undefined;
  /** Voices this model can speak with. Absent when the voice cannot be chosen. */
  voices?: { id: string; label: string }[] | undefined;
  /** Whether any provider voice id is accepted as `voice`, beyond the listed `voices`. */
  customVoice?: boolean | undefined;
  /** Turn eagerness values this model accepts. Absent when it cannot be chosen. */
  turnEagerness?: RealtimeTurnEagerness[] | undefined;
  /** The provider's defaults for the settings it offers, other than language. */
  voiceDefaults?: RealtimeVoiceSettings | undefined;
  /**
   * What the model can do on a call beyond voice. Absent from servers of
   * earlier releases: treat it as voice only.
   */
  capabilities?: RealtimeModelCallCapabilities | undefined;
  /** The workspace's saved voice settings for this model. */
  workspaceVoiceSettings?: RealtimeVoiceSettings | undefined;
  /** The organization's default voice settings for this model, used while the workspace has none. */
  organizationVoiceSettings?: RealtimeVoiceSettings | undefined;
  /** True on the model this workspace chose to start voice conversations with. */
  workspaceDefault?: boolean | undefined;
  /** True on the model the organization chose to start voice conversations with; a workspace's own choice wins. */
  organizationDefault?: boolean | undefined;
};

/** How readily a realtime voice model decides the speaker is done and answers. */
export type RealtimeTurnEagerness = "low" | "medium" | "high";

/**
 * Voice settings for a realtime voice model. Unset fields keep the provider's
 * default. A model offers only the settings its catalog entry lists
 * (`voices`/`customVoice`, `languages`, `turnEagerness`); a value it does not
 * offer is ignored rather than failing the call.
 */
export type RealtimeVoiceSettings = {
  /** A listed voice id, or any provider voice id where `customVoice` is offered. */
  voice?: string | undefined;
  /** Conversation language (a catalog `languages` code or a BCP 47 tag), for models that need one. */
  language?: string | undefined;
  turnEagerness?: RealtimeTurnEagerness | undefined;
};

export type WorkspaceRealtimeModelCatalogResponse = {
  models: WorkspaceRealtimeModelCatalogItem[];
};
export type SessionRealtimeState = "preparing" | "active" | "ended";
export type SessionRealtimeEndReason =
  | "user_stop"
  | "browser_unload"
  | "lease_expired"
  | "authority_revoked";

export type SessionRealtimeMode = {
  id: string;
  sessionId: string;
  operationId: string;
  browserInstanceId: string;
  model: SessionRealtimeModel;
  state: SessionRealtimeState;
  version: number;
  connectionEpoch: number;
  leaseExpiresAt: string;
  lastHeartbeatAt: string;
  startedAt: string;
  endedAt: string | null;
  endReason: SessionRealtimeEndReason | null;
};

export type BeginSessionRealtimeRequest = {
  operationId: string;
  browserInstanceId: string;
  ownerKey: string;
  model: SessionRealtimeModel;
  incomingCall?: { callId: string; device: string; answered?: boolean | undefined } | undefined;
};

export type RenewSessionRealtimeRequest = {
  browserInstanceId: string;
  ownerKey: string;
  expectedVersion: number;
  /** Whether the caller is sharing live video right now; the server bills video minutes from it. */
  videoActive?: boolean | undefined;
};

/** What a voice model can do on a call beyond voice, as the catalog lists it. */
export type RealtimeModelCallCapabilities = {
  /** The caller can share live video (a camera, or a screen on the web). */
  videoInput: boolean;
  /** The provider can pause the call while nobody speaks. */
  standby: boolean;
  /**
   * A connection can be prepared before the call starts, so starting makes
   * no provider request. Absent from servers of earlier releases: false.
   */
  instantConnect?: boolean | undefined;
  /**
   * The offer may pre-negotiate its events data channel. Absent from servers
   * of earlier releases: false.
   */
  preNegotiatedDataChannel?: boolean | undefined;
};

export type EndSessionRealtimeRequest = RenewSessionRealtimeRequest & {
  reason: Extract<SessionRealtimeEndReason, "user_stop" | "browser_unload">;
};

/** Server instruction to end a live call now (for example, out of credits). */
export type SessionRealtimeStopInstruction = {
  code: string;
  message: string;
};

export type SessionRealtimeMutationResponse = {
  mode: SessionRealtimeMode;
  replay: boolean;
  /** Present on a heartbeat when the server stopped extending the lease. */
  stop?: SessionRealtimeStopInstruction | undefined;
};

export type SessionStatus =
  | "queued"
  | "running"
  | "idle"
  | "requires_action"
  | "recovering"
  | "waiting_capacity"
  | "failed"
  | "cancelled";

// Mirror of `@opengeni/contracts` SandboxBackend (13 values; every member is
// additive at the end). 3-way enum parity is pinned by
// `test/contract-parity.test.ts`.
export type SandboxBackend =
  | "docker"
  | "modal"
  | "local"
  | "none"
  | "daytona"
  | "runloop"
  | "e2b"
  | "blaxel"
  | "cloudflare"
  | "vercel"
  | "selfhosted"
  | "opensandbox"
  | "compute";

// Mirror of `@opengeni/contracts` SandboxOs. Only "linux" is reachable in v1.
export type SandboxOs = "linux" | "macos" | "windows";

// Mirror of `@opengeni/contracts` SandboxCapabilityName.
export type SandboxCapabilityName =
  | "FileSystem"
  | "Terminal"
  | "Git"
  | "DesktopStream"
  | "Recording";

// Mirror of `@opengeni/contracts` CapabilityUnavailableReason.
export type CapabilityUnavailableReason =
  | "backend_unsupported"
  | "os_unsupported"
  | "not_provisioned"
  | "disabled_by_policy"
  | "lease_cold"
  | "tier_headless"
  // selfhosted (bring-your-own-compute) negotiation states:
  | "agent_offline"
  | "agent_reconnecting"
  | "consent_required"
  | "display_unavailable";

// Mirror of `@opengeni/contracts` SessionCapabilities (the negotiated handshake
// document). The descriptor table itself is NOT mirrored — it lives in
// contracts (P0.1) and is consumed by the SDK config in a later PR.
export type SessionCapabilities = {
  sessionId: string;
  backend: SandboxBackend;
  os: SandboxOs;
  liveness: "cold" | "warming" | "warm" | "draining";
  leaseEpoch: number;
  workspaceGeneration: number | null;
  archiveGeneration: number | null;
  archiveComplete: boolean;
  viewerHeartbeatIntervalMs: number;
  FileSystem: {
    available: boolean;
    readOnly: boolean;
    root: string;
    pathSep: "/" | "\\";
    treeMode: "lazy" | "snapshot";
    reason: CapabilityUnavailableReason | null;
  };
  Terminal: {
    transport: "sse-events" | "pty-ws" | "relay-pty" | null;
    ptyCapable: boolean;
    shell: string;
    url: string | null;
    token: string | null;
    expiresAt: string | null;
    reason: CapabilityUnavailableReason | null;
  };
  Git: {
    available: boolean;
    repos: string[];
    reason: CapabilityUnavailableReason | null;
  };
  DesktopStream: {
    // "relay-frames" + "frames": the selfhosted framebuffer stream — PNG-per-frame
    // protobuf datagrams over the relay, painted by a canvas client (NOT RFB).
    transport: "vnc-ws" | "rdp-ws" | "webrtc" | "relay-frames" | null;
    client: "novnc" | "web-rdp" | "frames" | null;
    mode: "read-only" | "interactive";
    url: string | null;
    token: string | null;
    expiresAt: string | null;
    resolution: [number, number];
    unredacted: boolean;
    requiresAcknowledgment: boolean;
    acknowledged: boolean;
    // Shared-exposure disclosure (addendum E.1): `shared` when the group has >1
    // session; `sharedSessionIds` lists the OTHER sessions' ids ONLY (never their
    // conversation/metadata).
    shared: boolean;
    sharedSessionIds: string[];
    reason: CapabilityUnavailableReason | null;
  };
  Recording: {
    available: boolean;
    modes: ("manual" | "on-turn" | "on-verify")[];
    codecs: ("h264-mp4" | "vp9-webm")[];
    reason: CapabilityUnavailableReason | null;
  };
  /** @deprecated Use the managed ComputerSession interaction tools. */
  ComputerUse: {
    available: boolean;
    readOnly: boolean;
    reason: CapabilityUnavailableReason | null;
  };
  negotiatedAt: string;
};

// Convenience aliases for the per-surface cells of `SessionCapabilities`, so the
// client hooks/components can take a single cell without restating the inline
// shape. These are exact structural views of the cells above.
export type FileSystemCapability = SessionCapabilities["FileSystem"];
export type TerminalCapability = SessionCapabilities["Terminal"];
export type GitCapability = SessionCapabilities["Git"];
export type DesktopStreamCapability = SessionCapabilities["DesktopStream"];
export type RecordingCapability = SessionCapabilities["Recording"];
/** @deprecated Use the managed ComputerSession interaction tools. */
export type ComputerUseCapability = SessionCapabilities["ComputerUse"];

// ── Stream-surfacing client surface (Phase 5) ───────────────────────────────
// Mirrors of the contracts viewer-attach / acknowledge / heartbeat shapes that
// the capability-gated client (`@opengeni/react`) drives. The desktop pixel
// plane rides Channel B (direct-to-provider noVNC); the structured terminal/
// files/git surfaces ride Channel A (the existing event spine + the synchronous
// fs/git/terminal point queries above). These are TYPES only, so ordinary SDK
// entries do not reach the contracts runtime; the contract-parity test pins them.

// Mirror of `@opengeni/contracts` StreamUrlRotatedPayload — the Channel-A event
// the client folds in to hot-swap its noVNC socket on a box rollover, fenced on
// leaseEpoch.
export type StreamUrlRotatedPayload = {
  url: string;
  token: string | null;
  expiresAt: string | null;
  leaseEpoch: number;
  transport: "vnc-ws";
  viewerId: string | null;
};
export type StreamOpenedPayload = {
  viewerId: string;
  shared: boolean;
  viewerCount: number;
};
export type StreamClosedPayload = {
  viewerId: string;
  reason: "client-disconnect" | "reaped" | "revoked" | "box-rollover";
  viewerCount: number;
};
export type StreamRevokedPayload = {
  viewerId: string | null;
  reason: "grant-revoked" | "session-failed" | "admin";
};

// Mirror of `@opengeni/contracts` AttachViewerRequest. Omitting `viewerId` mints
// a fresh holder id (returned on the response, carried through heartbeat/detach).
// Plane flags are exact: credentials are minted only for the requested live
// surfaces and each surface enforces its own permission. An omitted plane set is
// retained as the legacy terminal-only request; current clients send all flags.
export type AttachViewerRequest = {
  viewerId?: string | undefined;
  desktop?: boolean | undefined;
  terminal?: boolean | undefined;
  files?: boolean | undefined;
  /** How long ago the person last interacted with the page; omit when
   * unknown. */
  lastInteractionAgeMs?: number | undefined;
};

// Mirror of `@opengeni/contracts` ViewerHolder + the P4.2 desktop-stream fields
// the POST /viewers handler folds in when the pixel plane is minted in-process.
export type ViewerHolder = {
  viewerId: string;
  sandboxGroupId: string;
  liveness: "cold" | "warming" | "warm" | "draining";
  leaseEpoch: number;
  workspaceGeneration: number | null;
  archiveGeneration: number | null;
  archiveComplete: boolean;
  viewerHeartbeatIntervalMs: number;
  dataPlaneUrl: string | null;
  /** How long the viewer may go without reporting interaction on its
   * heartbeat before a box held only by viewers may be drained. Null when the
   * idle drain is disabled; absent from older servers. */
  viewerIdleDrainMs?: number | null | undefined;
};
export type AttachViewerResponse = ViewerHolder & {
  // The scoped desktop-stream address minted for THIS holder (P4.2). Null when
  // the deployment is headless / desktop is disabled / the mint degraded —
  // the client then falls back to the Channel-A surfaces only.
  streamToken: string | null;
  streamExpiresAt: string | null;
  resolution: [number, number] | null;
  transport: "vnc-ws" | "relay-frames" | null;
  client: "novnc" | "frames" | null;
  // The scoped ttyd PTY-over-websocket address minted for THIS holder — the REAL
  // interactive terminal, symmetric with the desktop pixel plane (same Modal
  // tunnel, same scoped stream token). Populated on a warm box; null when the
  // terminal mint degraded (headless / no secret / tunnel failure), in which case
  // the client falls back to the Channel-A read-only command-output firehose.
  // `terminalTransport` is "pty-ws" iff a live `terminalUrl` was minted.
  terminalUrl: string | null;
  terminalToken: string | null;
  terminalExpiresAt: string | null;
  terminalTransport: "pty-ws" | "relay-pty" | null;
};

// Mirror of `@opengeni/contracts` AcknowledgeStreamRequest/Response — the
// un-redacted-pixel + shared-exposure consent gate (P3.2).
export type AcknowledgeStreamRequest = {
  acknowledgeUnredacted?: boolean | undefined;
  acknowledgeShared?: boolean | undefined;
};
export type AcknowledgeStreamResponse = {
  acknowledged: boolean;
  acknowledgedShared: boolean;
};

// Mirror of `@opengeni/contracts` ViewerHeartbeatRequest/Response — the
// Channel-A viewer-liveness ping, epoch-fenced (a stale-epoch beat → alive:false
// → the client re-attaches).
// `lastInteractionAgeMs`: how long ago the person last interacted with the
// page; omit it when unknown.
export type ViewerHeartbeatRequest = {
  leaseEpoch: number;
  lastInteractionAgeMs?: number | undefined;
};
export type ViewerHeartbeatResponse = { alive: boolean };

export type ReasoningEffort = "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
export type LatencyMode = "standard" | "priority" | "fast" | "ultrafast";
export type GitCredentialProvider = "github" | "gitlab" | "azure_devops";
export type GitCredentialBindingId = string;
export type GitRepositoryAccess = "read" | "write";

export type RepositoryResourceRef = {
  kind: "repository";
  uri: string;
  ref: string;
  /** Exact immutable commit that repository materialization must produce. */
  expectedCommitSha?: string | undefined;
  /**
   * Optional workspace-relative override. When omitted, Opengeni persists
   * `repos/<encoded-host>/<owner>/<repo>` so equal names on different Git
   * providers do not collide. Explicit paths are portable, traversal-free, and
   * collision-checked case-insensitively before sandbox execution.
   */
  mountPath?: string | undefined;
  subpath?: string | undefined;
  provider?: GitCredentialProvider | undefined;
  connectionType?: "github_personal" | undefined;
  credentialBindingId?: GitCredentialBindingId | undefined;
  access?: GitRepositoryAccess | undefined;
  repositoryId?: number | string | undefined;
  installationId?: number | string | undefined;
  projectId?: number | string | undefined;
  connectionId?: string | undefined;
  githubInstallationId?: number | undefined;
  githubRepositoryId?: number | undefined;
  /**
   * Best-effort materialization: a failed clone logs a warning and the
   * session continues without this repository instead of failing sandbox
   * setup. Omit it to keep a failed clone fatal.
   */
  optional?: boolean | undefined;
};

/** Value mirror of `@opengeni/contracts`; parity-tested without importing it from ordinary SDK entries. */
export const DEFAULT_FILE_RESOURCE_MOUNT_ROOT = ".opengeni/files" as const;

export type FileResourceRef = {
  kind: "file";
  fileId: string;
  /** Optional workspace-relative override; defaults to `.opengeni/files/<file-id>`. */
  mountPath?: string | undefined;
};

export type ResourceRef = RepositoryResourceRef | FileResourceRef;

export type ToolRef = {
  kind: "mcp";
  id: string;
  /** Narrow this connection's authorized tool names; an empty list allows none. */
  allowedTools?: string[] | undefined;
  /** Skip this server when its connect/tools-list fails instead of failing the turn. */
  optional?: boolean | undefined;
  /**
   * Put tool schemas on the first model request instead of behind `tool_search`
   * progressive discovery: `true` for every tool of this server, or the exact
   * unprefixed names of its everyday tools (its other tools stay searchable).
   * A startup choice only; grants nothing, and names the server does not
   * authorize are ignored.
   */
  eager?: boolean | string[] | undefined;
};

export type SessionToolPolicy = {
  mode: "workspace_default" | "explicit" | "inherited";
  inheritedFromSessionId: string | null;
  excludedMcpServerIds?: string[] | undefined;
};

export type UpdateSessionToolPolicyRequest =
  | {
      mode: "workspace_default";
      excludedMcpServerIds?: string[] | undefined;
      firstPartyMcpPermissions?: Permission[] | undefined;
      expectedVersion: number;
    }
  | {
      mode: "explicit";
      tools: ToolRef[];
      firstPartyMcpTools: FirstPartyMcpToolName[];
      firstPartyMcpPermissions?: Permission[] | undefined;
      expectedVersion: number;
    };

/**
 * The person finished setup from a capability card the agent posted in this
 * chat. The server wakes the agent once per card so it continues the request
 * that needed the capability. Name the capability from an agent's
 * recommendation card, or the connected account from that account's own card
 * (for example after allowing more access); the account continues only once
 * it is active and holds the access the card asked for. `alreadyDone`: the
 * card found setup already finished when it loaded while its chat still waited
 * on it; only the person the card asked can settle that wait.
 */
export type ContinueAfterCapabilitySetupRequest =
  | { capabilityId: string; alreadyDone?: boolean | undefined }
  | { connectionId: string; alreadyDone?: boolean | undefined };

/** Why no continuation was sent. Each is a normal outcome, not an error. */
export type CapabilitySetupContinuationSkipReason =
  | "no_card"
  | "later_message"
  | "not_ready"
  | "not_applicable"
  | "not_requester"
  | "session_closed"
  | "not_waiting";

export type ContinueAfterCapabilitySetupResponse =
  | { outcome: "queued" | "already_queued"; updateId: string }
  | { outcome: "not_needed"; reason: CapabilitySetupContinuationSkipReason };

export type SessionEffectiveToolPolicy = {
  mode: SessionToolPolicy["mode"];
  inheritedFromSessionId: string | null;
  selectedIds: string[];
  effectiveIds: string[];
  mandatoryIds: string[];
  lazyRouter: {
    state: "required" | "disabled";
    deferredIds: string[];
  };
  configuredIds: string[];
  droppedIds: string[];
  counts: {
    selected: number;
    effective: number;
    mandatory: number;
    deferred: number;
    configured: number;
    dropped: number;
  };
  idsTruncated: boolean;
};

export type SessionGoalReportRequirement = { id: string; title: string };
export type SessionGoalReportDelivery = {
  requirementId: string;
  artifactId: string;
  inspectionReceiptId: string;
};

export type GoalSpec = {
  text: string;
  successCriteria?: string | undefined;
  rootConstraints?: string[] | undefined;
  reportRequirements?: SessionGoalReportRequirement[] | undefined;
  maxAutoContinuations?: number | undefined;
  mutationPolicy?: SessionGoalMutationPolicy | undefined;
};

export type SessionMcpServerInput = {
  id: string;
  name?: string | undefined;
  url: string;
  allowedTools?: string[] | undefined;
  /**
   * Tools the agent has from the first model request: `true` for every tool,
   * or exact unprefixed tool names (the rest stay searchable). Same as listing
   * this server in `tools` with `eager`, without turning an omitted `tools`
   * list into an explicit allow-list.
   */
  eager?: boolean | string[] | undefined;
  timeoutMs?: number | undefined;
  cacheToolsList?: boolean | undefined;
  /** Require human approval for every tool, or only the listed unprefixed tool names. */
  requireApproval?: boolean | string[] | undefined;
  headers?: Record<string, string> | undefined;
  connectionRef?: McpServerConnectionRef | undefined;
};

export type SessionMcpCredentialUpdateInput = {
  id: string;
  headers: Record<string, string>;
};

export type RotateSessionMcpCredentialsRequest = {
  operationKey: string;
  updates: Array<
    {
      id: string;
      expectedCredentialVersion: number;
      expectedServerUrl: string;
    } & (
      | { headers: Record<string, string> }
      | {
          nativeConnectionId: string;
          replacementServerUrl?: string | undefined;
        }
    )
  >;
};

export type RotateSessionMcpCredentialsReceipt = {
  operationKey: string;
  sessionId: string;
  servers: Array<{ id: string; credentialVersion: number }>;
  appliedAt: string;
};

export type SessionMcpApprovalPolicy = boolean | string[];

export type SessionMcpServerMetadata = {
  id: string;
  name: string | null;
  url: string;
  headerNames: string[];
  credentialVersion: number;
  requireApproval: SessionMcpApprovalPolicy;
  connectionRef: McpServerConnectionRef | null;
};

export type UpdateSessionMcpApprovalPolicyRequest = {
  requireApproval: SessionMcpApprovalPolicy;
};

export type UpdateSessionMcpApprovalPolicyResponse = {
  server: SessionMcpApprovalPolicyTarget;
  effectiveFrom: "next_attempt";
};

export type SessionMcpApprovalPolicyTarget =
  | SessionMcpServerMetadata
  | {
      id: string;
      source: "workspace";
      requireApproval: SessionMcpApprovalPolicy;
    };

export type ConnectionKind = "oauth2" | "api_key" | "app_install" | "delegated";
export type ConnectionStatus = "active" | "needs_reauth" | "revoked" | "error";

export type UserResourceDelegation = {
  authorityId: string;
  grantId: string;
  organizationId: string;
  workspaceId: string;
  sessionId: string | null;
  action: string;
  mode: "once" | "session" | "always";
  context: "user_private" | "workspace_shared";
  authorityEpoch: number | null;
  authorityGeneration: number;
  grantGeneration: number;
  resourceVersionId?: string | null | undefined;
};

export type McpConnectionAccountSelection = {
  serverId: string;
  connectionId: string;
};

export type McpServerConnectionRef = {
  connectionId?: string | undefined;
  accountSelection?: "all_eligible" | undefined;
  authoritySource?: "host" | undefined;
  /** accepted_turn is configuration-only; each accepted owner must select a grant. */
  hostBinding?:
    | { bindingId: string; generation: number }
    | { selection: "accepted_turn" }
    | undefined;
  provider?: string | undefined;
  providerDomain: string;
  kind?: ConnectionKind | undefined;
  scopes?: string[] | undefined;
  resource?: string | undefined;
  selectedResources?:
    | Array<{
        id: string;
        kind: "repository";
      }>
    | undefined;
  subjectScope?: "workspace" | "subject" | undefined;
};

export type McpPersonalConnectionDelegation = {
  serverId: string;
  connectionId: string;
  ownerSubjectId: string;
  providerDomain: string;
  kind?: ConnectionKind | undefined;
};

export type McpPersonalConnectionSummary = Pick<
  McpPersonalConnectionDelegation,
  "serverId" | "providerDomain"
>;

export type ConnectionMetadata = {
  id: string;
  authorityId?: string | undefined;
  accountId: string;
  workspaceId: string;
  subjectId: string | null;
  providerDomain: string;
  kind: ConnectionKind;
  status: ConnectionStatus;
  grantedScopes: string[];
  expiresAt: string | null;
  lastRefreshAt: string | null;
  lastUsedAt: string | null;
  lastError: string | null;
  version: number;
  verifiedInstallAt?: string | null;
  verifiedInstallVersion?: number | null;
  metadata: Record<string, unknown>;
  /**
   * The name the person gave this connection. Shown when the provider doesn't
   * say which account it is (an API key); a provider identity such as an
   * email always comes first. Absent when unnamed and from older servers.
   */
  label?: string | null | undefined;
  /**
   * Who this connection is signed in as: the account's email or name (and its
   * team or workspace, where one is named), read from the connection's
   * metadata: sign-ins record it from the provider, and connections created
   * through the API carry what their creator supplied. Null when no user is
   * named. Display only, not proof of identity. Absent from older servers.
   */
  accountLabel?: string | null | undefined;
  /**
   * Whether this OAuth MCP account can be told apart from another account of
   * the same service: `verified` (its account is known), `reconnect` (sign in
   * again once before adding another), or `single` (the service doesn't say
   * which account it is, so each person can connect one). Absent for other
   * connections and from older servers.
   */
  accountIdentity?: "verified" | "reconnect" | "single" | undefined;
  /**
   * A workspace's own OpenAI, Azure OpenAI or OpenAI-compatible model key
   * only (those providers report no cost): the price its model was given, or
   * null. Absent for other connections and from older servers.
   */
  listPrice?: ConnectedModelListPrice | null | undefined;
  /**
   * A workspace's own model key only, in workspace connection lists: whether
   * its model's usage gets a cost estimate. False means its calls are
   * recorded as unpriced and spend limits can't count them.
   */
  listPriceKnown?: boolean | undefined;
  createdBySubjectId: string | null;
  updatedBySubjectId: string | null;
  createdAt: string;
  updatedAt: string;
  /**
   * Your own login only: whether it works for your messages in the workspace
   * this list was read from. It does in your Personal workspace and in each
   * shared workspace where it is turned on; it starts on where it was added.
   */
  turnedOnHere?: boolean | undefined;
  /**
   * The standing grant that turns your own login on here; revoke it with
   * `revokeUserResourceGrant` to stop using the login here. Null in your
   * Personal workspace, which needs none.
   */
  turnedOnHereGrantId?: string | null | undefined;
};

/** Where a brokered credential is written on each outbound provider request. */
export type ConnectionCredentialPlacement = {
  carrier: "header" | "query" | "cookie";
  name: string;
  value: string;
  /** Prepended to `value`, for example `"Bearer "` or `"Token "`. */
  prefix?: string | undefined;
};

/**
 * Write-only secret for a brokered `api_key` Connection (API Integrations and
 * MCP servers). The broker never infers a location: use exact `headers`, or
 * `placements` when the provider expects a query parameter or cookie (API
 * Integrations only) or a prefixed value. Match the carrier/name reported by
 * `previewApiIntegration().auth`. A bare `{ apiKey }` is rejected with 422.
 *
 * @example { headers: { Authorization: "Token abc123" } }
 * @example { placements: [{ carrier: "header", name: "X-Api-Key", value: "abc123" }] }
 */
export type ApiKeyConnectionCredential =
  | { headers: Record<string, string>; placements?: never }
  | { placements: ConnectionCredentialPlacement[]; headers?: never };

type CreateConnectionRequestBase = {
  providerDomain: string;
  ownership?: ConnectionOwnership | undefined;
  /** @deprecated use ownership */
  subjectId?: string | null | undefined;
  grantedScopes?: string[] | undefined;
  expiresAt?: string | null | undefined;
  operationId?: string | undefined;
  /** Direct OpenAI/Azure keys only: verify the provider/model before saving. */
  verifyModelAccess?: boolean | undefined;
  /** A name for the connection (at most 80 characters), shown when the provider gives no account identity. */
  label?: string | null | undefined;
};

export type CreateConnectionRequest = CreateConnectionRequestBase &
  (
    | {
        kind: "api_key";
        credential: ApiKeyConnectionCredential;
        metadata?: Record<string, unknown> | undefined;
      }
    | {
        /**
         * Workspace model-provider key lane (Vercel AI Gateway / OpenRouter),
         * selected by `metadata.credentialRole`; not usable by integrations.
         */
        kind: "api_key";
        credential: { apiKey: string };
        metadata: { credentialRole: string } & Record<string, unknown>;
      }
    | {
        kind: Exclude<ConnectionKind, "api_key">;
        credential: Record<string, unknown>;
        metadata?: Record<string, unknown> | undefined;
      }
  );

export type PersonalGitHubConnectionMetadata = {
  credentialRole: "opengeni_github_personal";
  providerFamily: "github";
  providerPrincipalId: string;
  githubUserId: string;
  githubLogin: string;
  oauthEnvironment: string;
  oauthClientMarker: string;
  credentialBindingId: string;
  connectedAt: string;
  lastVerifiedAt: string;
  refreshTokenExpiresAt?: string | null | undefined;
  disconnectedAt?: string | null | undefined;
  [key: string]: unknown;
};

export type PersonalGitHubOAuthStartRequest = {
  connectionId?: string | undefined;
  returnPath?: string | undefined;
};

export type PersonalGitHubOAuthStartResponse = {
  authorizationUrl: string;
  expiresAt: string;
};

export type PersonalGitHubConnectionStatusResponse = {
  enabled: boolean;
  connection: ConnectionMetadata | null;
  reviewUrl: string | null;
  /** "All my repositories" can be turned on. Absent from older servers. */
  allRepositoriesAvailable?: boolean | undefined;
};

export type PersonalGitHubDisconnectRequest = {
  expectedVersion: number;
  idempotencyKey: string;
};

export type PersonalGitHubRepositoryAccess = "read" | "write";

export type PersonalGitHubRepositoryPermissions = {
  pull: boolean;
  push: boolean;
  admin: boolean;
  maintain: boolean;
  triage: boolean;
};

export type PersonalGitHubRepository = {
  repositoryId: string;
  fullName: string;
  canonicalUrl: string;
  defaultBranch: string;
  visibility: "public" | "private" | "internal";
  private: boolean;
  archived: boolean;
  disabled: boolean;
  permissions: PersonalGitHubRepositoryPermissions;
};

export type PersonalGitHubSelectedRepository = PersonalGitHubRepository & {
  selectedAccess: PersonalGitHubRepositoryAccess;
  selectionGeneration: number;
  selectedAt: string;
  lastVerifiedAt: string;
};

export type PersonalGitHubRepositorySelectionState = {
  connectionAuthorityGeneration: number;
  credentialBindingId: string;
  providerPrincipalId: string;
  selectionGeneration: number;
  /**
   * "All my repositories": every repository the person can access on GitHub,
   * up to this access. Null (or absent from older servers) means only
   * `repositories`, which are kept while the mode is on.
   */
  allRepositoriesAccess?: PersonalGitHubRepositoryAccess | null | undefined;
  repositories: PersonalGitHubSelectedRepository[];
};

export type PersonalGitHubRepositoryCatalogItem = PersonalGitHubRepository & {
  /** The saved per-repository choice. */
  selectedAccess: PersonalGitHubRepositoryAccess | null;
  /**
   * The access Opengeni may use now: the saved choice, or in "All my
   * repositories" that mode's access lowered to GitHub's permission. Null
   * when not usable; absent from older servers, where `selectedAccess` is it.
   */
  effectiveAccess?: PersonalGitHubRepositoryAccess | null | undefined;
};

export type ListPersonalGitHubRepositoriesOptions = {
  cursor?: number | undefined;
  limit?: number | undefined;
  /** Find repositories by `owner/name` across everything the person can access (not paged). */
  query?: string | undefined;
};

export type ListPersonalGitHubRepositoriesResponse = {
  repositories: PersonalGitHubRepositoryCatalogItem[];
  nextCursor: number | null;
  selection: PersonalGitHubRepositorySelectionState;
};

export type PersonalGitHubRepositorySelectionInput = {
  repositoryId: string;
  fullName: string;
  access: PersonalGitHubRepositoryAccess;
};

export type ReplacePersonalGitHubRepositorySelectionsRequest = {
  expectedConnectionAuthorityGeneration: number;
  expectedSelectionGeneration: number;
  idempotencyKey: string;
  repositories: PersonalGitHubRepositorySelectionInput[];
  /** Turn "All my repositories" on with this access, or off with null. Omitted keeps it. */
  allRepositoriesAccess?: PersonalGitHubRepositoryAccess | null | undefined;
};

export type VerifyPersonalGitHubRepositorySelectionsRequest = {
  expectedConnectionAuthorityGeneration: number;
  expectedSelectionGeneration: number;
  idempotencyKey: string;
};

export type OpenGeniSlackBotInstallRequest = {
  /** Existing Opengeni Slack bot connection to reinstall in place. */
  connectionId?: string | undefined;
};

export type AvailableOpenGeniSlackBots = {
  connections: ConnectionMetadata[];
  organizationSharedConnectionIds: string[];
};
/** "Create Slack app" for a self-hosted install's admins; `open` only while
 * the deployment has no Slack app and opted in. */
export type OpenGeniSlackAppSetup = {
  open: boolean;
  /** Slack's create-from-manifest page with this deployment's manifest. */
  createUrl: string | null;
  /** The same manifest as JSON text, to paste into Slack by hand. */
  manifest: string | null;
  /** Deployment settings still to set, such as OPENGENI_SLACK_CLIENT_ID. */
  missingSettings: string[];
};
export type UpdateOpenGeniSlackBotOrganizationAccess = {
  enabled: boolean;
  workspaceIds?: string[] | null;
};
export type OpenGeniSlackBotOrganizationAccess = {
  enabled: boolean;
  generation: number;
  workspaceIds?: string[] | null;
};

export type FikenInstallRequest = {
  apiToken: string;
  defaultCompanySlug?: string | undefined;
  /** Existing Fiken connection to rewrite in place (reconnect). */
  connectionId?: string | undefined;
};

export type FikenOAuthStartRequest = {
  returnPath?: string | undefined;
  /** Existing Fiken connection to re-authorize in place (reconnect). */
  connectionId?: string | undefined;
};

export type FikenOAuthStartResponse = {
  authorizationUrl: string;
  expiresAt: string;
};

export type OpenGeniSlackBotInstallStart = {
  authorizationUrl: string;
  expiresAt: string;
};

export type SlackInstallationBindingState = "active" | "quarantined";

export type SlackInstallationBinding = {
  id: string;
  accountId: string;
  accountName: string;
  workspaceId: string;
  workspaceName: string;
  connectionId: string;
  connectionStatus: ConnectionStatus;
  connectionVersion: number;
  slackTeamId: string;
  slackTeamName: string;
  botId: string;
  botUserId: string;
  botDisplayName: "Opengeni" | "Opengeni Staging" | "OpenGeni" | "OpenGeni Staging";
  state: SlackInstallationBindingState;
  quarantineReason: string | null;
  version: number;
  createdAt: string;
  updatedAt: string;
};

export type ListSlackInstallationBindingsResponse = {
  bindings: SlackInstallationBinding[];
};

export type GoogleDriveTargetScope = "user" | "workspace" | "organization";
export type ConnectorDocumentDestinationAuthority = "organization" | "workspace" | "personal";
export type ConnectorDocumentDestinationSelection = {
  authorityKind: ConnectorDocumentDestinationAuthority;
  collectionId: string | null;
};
export type ConnectorDocumentDestination = ConnectorDocumentDestinationSelection & {
  authorityAccountId: string;
  authorityWorkspaceId: string | null;
  authoritySubjectId: string | null;
};
export type GoogleDriveSyncCadence = "manual" | "hourly" | "daily";
export type GoogleDriveReadPolicy = "allow" | "ask" | "block";
export type GoogleDriveConnectionLifecycleState =
  | "active"
  | "paused"
  | "token_revoked"
  | "app_removed"
  | "disconnected"
  | "reconnect_required"
  | "reconsent_required";

export type GoogleDriveConnectionLifecycle =
  | {
      state: Exclude<GoogleDriveConnectionLifecycleState, "app_removed">;
      recoverable: true;
      observedAt: string;
    }
  | { state: "app_removed"; recoverable: false; observedAt: string };

export type GoogleDriveSelectedSource = {
  id: string;
  name: string;
  mimeType: string;
  driveId: string | null;
  destination?: ConnectorDocumentDestination | undefined;
  /** @deprecated Missing destinations resolve to the current workspace boundary. */
  targetScope?: GoogleDriveTargetScope | undefined;
  syncCadence: GoogleDriveSyncCadence;
  syncEnabled: boolean;
  configGeneration: number;
  readPolicy: GoogleDriveReadPolicy;
  selectedAt: string;
};

export type GoogleDriveConnectionMetadata = {
  credentialRole: "google_drive_metadata";
  credentialLabel: "Google Drive read-only source sync" | "Google Drive metadata browser";
  googlePermissionId: string;
  googleEmail: string;
  googleDisplayName: string | null;
  verifiedAt: string;
  accessMode: "file_only" | "metadata_readonly" | "readonly";
  lifecycle?: GoogleDriveConnectionLifecycle | undefined;
  outputDestination?: GoogleDriveOutputDestination | undefined;
  documentDestination?: ConnectorDocumentDestination | undefined;
  selectedSources?: GoogleDriveSelectedSource[] | undefined;
  /** @deprecated Read selectedSources; retained while existing connections migrate. */
  selectedSource?: GoogleDriveSelectedSource | null | undefined;
  [key: string]: unknown;
};

export type GoogleDriveOutputDestination = {
  folderId: string;
  folderName: string;
  driveId: string | null;
  location: "my_drive" | "shared_drive";
  selectedAt: string;
};

export type GoogleDriveOAuthStartRequest = {
  connectionId?: string | undefined;
  capability?: "source_read" | "publish" | undefined;
};

export type GoogleDriveOAuthStartResponse = {
  authorizationUrl: string;
  expiresAt: string;
};

export type GoogleDriveLifecycleActionRequest = {
  action: "pause" | "resume";
  expectedVersion: number;
};

export type GoogleDriveDisconnectRequest = {
  expectedVersion: number;
  idempotencyKey: string;
};

export type GoogleDriveBrowseItem = {
  id: string;
  name: string;
  mimeType: string;
  kind: "folder" | "file";
  driveId: string | null;
  modifiedTime: string | null;
  size: string | null;
  webViewLink: string | null;
};

export type GoogleDriveBrowseResponse = {
  connection: ConnectionMetadata;
  parentId: string;
  current: GoogleDriveBrowseItem | null;
  items: GoogleDriveBrowseItem[];
  nextPageToken: string | null;
  incompleteSearch: boolean;
};

export type AtlassianSourceKind = "jira_project" | "confluence_space";
export type AtlassianSyncCadence = "manual" | "hourly" | "daily";
export type AtlassianReadPolicy = "allow" | "ask" | "block";
export type AtlassianConnectionLifecycle = {
  state:
    | "active"
    | "paused"
    | "token_revoked"
    | "app_removed"
    | "disconnected"
    | "reconnect_required"
    | "reconsent_required";
  recoverable: boolean;
  observedAt: string;
};
export type AtlassianSelectedSource = {
  id: string;
  cloudId: string;
  siteName: string;
  siteUrl: string;
  resourceId: string;
  key: string;
  name: string;
  kind: AtlassianSourceKind;
  destination?: ConnectorDocumentDestination | undefined;
  syncCadence: AtlassianSyncCadence;
  syncEnabled: boolean;
  configGeneration: number;
  readPolicy: AtlassianReadPolicy;
  selectedAt: string;
};
export type AtlassianConnectionMetadata = {
  credentialRole: "atlassian_knowledge";
  credentialLabel: "Atlassian read-only knowledge sync";
  atlassianAccountId: string;
  displayName: string;
  email?: string | null | undefined;
  sites: Array<{
    cloudId: string;
    name: string;
    url: string;
    products: Array<"jira" | "confluence">;
  }>;
  verifiedAt: string;
  accessMode: "readonly";
  lifecycle?: AtlassianConnectionLifecycle | undefined;
  documentDestination?: ConnectorDocumentDestination | undefined;
  selectedSources: AtlassianSelectedSource[];
  [key: string]: unknown;
};
export type AtlassianOAuthStartResponse = {
  authorizationUrl: string;
  expiresAt: string;
};
export type AtlassianLifecycleActionRequest = {
  action: "pause" | "resume";
  expectedVersion: number;
};
export type AtlassianDisconnectRequest = {
  expectedVersion: number;
  idempotencyKey: string;
};
export type AtlassianBrowseItem = {
  id: string;
  cloudId: string;
  siteName: string;
  siteUrl: string;
  resourceId: string;
  key: string;
  name: string;
  kind: AtlassianSourceKind;
  description: string | null;
  webUrl: string;
};
export type AtlassianBrowseResponse = {
  connection: ConnectionMetadata;
  items: AtlassianBrowseItem[];
};

export type SaveGoogleDriveSourceRequest = {
  sources: Array<Pick<GoogleDriveBrowseItem, "id" | "name" | "mimeType" | "driveId">>;
  destination?: ConnectorDocumentDestinationSelection | undefined;
  /** @deprecated Legacy requests resolve to workspace authority. */
  targetScope?: GoogleDriveTargetScope | undefined;
  syncCadence: GoogleDriveSyncCadence;
  syncEnabled: boolean;
  readPolicy: GoogleDriveReadPolicy;
};

export type GoogleDriveKnowledgeSourceItem = {
  id: string;
  name: string;
  mimeType: string;
  driveId?: string | undefined;
  sourceKind: "my_drive" | "shared_drive" | "folder";
  includeDescendants: boolean;
};

export type GoogleDriveKnowledgeSourceDestination = {
  authorityKind: ConnectorDocumentDestinationAuthority;
  authorityAccountId: string;
  authorityWorkspaceId?: string | undefined;
  authoritySubjectId?: string | undefined;
  collectionId?: string | undefined;
};

export type GoogleDriveKnowledgeSourceConfig = {
  sources: GoogleDriveKnowledgeSourceItem[];
  destination: GoogleDriveKnowledgeSourceDestination;
  syncCadence: GoogleDriveSyncCadence;
  readPolicy: GoogleDriveReadPolicy;
};

export type SaveGoogleDriveIntegrationSourceRequest = SaveGoogleDriveSourceRequest & {
  expectedVersion?: number | undefined;
  idempotencyKey: string;
};

export type UpdateConnectionRequest = {
  providerDomain?: string | undefined;
  subjectId?: string | null | undefined;
  kind?: ConnectionKind | undefined;
  status?: ConnectionStatus | undefined;
  credential?: Record<string, unknown> | undefined;
  grantedScopes?: string[] | undefined;
  expiresAt?: string | null | undefined;
  metadata?: Record<string, unknown> | undefined;
  /**
   * Rename the connection (at most 80 characters); null or blank removes the
   * name. Send it on its own: a rename never changes the credential, its
   * version or the account already-accepted work uses.
   */
  label?: string | null | undefined;
  expectedVersion?: number | undefined;
  operationId?: string | undefined;
};

export type ConnectionResponse = {
  connection: ConnectionMetadata;
};

export type ListConnectionsResponse = {
  connections: ConnectionMetadata[];
};

/**
 * How many things in a workspace need the reading person, each counting only
 * what they may fix: `connections` whose sign-in stopped working (their own,
 * plus shared ones when they manage connections), and `automations` they can
 * act on that paused themselves, were flagged for failing, or whose newest run
 * failed. Tolerate new keys.
 */
export type WorkspaceAttentionCounts = {
  connections: number;
  automations: number;
};

export type ConnectionOwnership = "workspace" | "personal";

export type OAuthStartRequest = {
  providerDomain?: string | undefined;
  mcpUrl?: string | undefined;
  resource?: string | undefined;
  requestedScopes?: string[] | undefined;
  returnPath?: string | undefined;
  /** Exact trusted-host destination; requires verified external-user mode. */
  returnUrl?: string | undefined;
  connectionId?: string | undefined;
  /** Sign in a further account instead of refreshing your existing active one.
   * Never combined with connectionId. */
  newAccount?: true | undefined;
  ownership?: ConnectionOwnership | undefined;
  /** The catalog capability this sign-in is for; the callback turns it on
   * with the new account, so setup finishes even if no page loads afterwards. */
  capabilityId?: string | undefined;
  oauthClient?:
    | {
        clientId: string;
        clientSecret?: string | undefined;
        tokenEndpointAuthMethod?: "none" | "client_secret_post" | "client_secret_basic" | undefined;
      }
    | undefined;
};

export type OAuthStartResponse = {
  state: string;
  authorizationUrl: string | null;
  expiresAt: string;
};

export type SocialProvider =
  | "x"
  | "reddit"
  | "linkedin"
  | "instagram"
  | "facebook"
  | "tiktok"
  | "youtube"
  | "custom";

export type SocialConnectionStatus = "connected" | "needs_reauth" | "disabled";

export type SocialConnection = {
  id: string;
  accountId: string;
  workspaceId: string;
  provider: SocialProvider;
  accountHandle: string;
  accountName: string | null;
  externalAccountId: string | null;
  ownership: "workspace" | "personal";
  status: SocialConnectionStatus;
  scopes: string[];
  credentialRef: string | null;
  tokenMetadata: Record<string, unknown>;
  metadata: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
};

export type SocialOAuthStartRequest = {
  provider: "x" | "reddit";
  ownership?: "workspace" | "personal" | undefined;
  scopes?: string[] | undefined;
  returnPath?: string | undefined;
};

/** The immutable principal whose authority accepted a session or turn. */
export type TurnInitiator = {
  kind: "subject" | "service";
  subjectId: string;
  /** Display-only snapshot; never an authorization input. */
  label?: string | undefined;
};

/** A trusted embedding host's causal machine/service principal. */
export type ServiceTurnInitiator = TurnInitiator & { kind: "service" };

export type TurnInitiatorContext = Record<string, unknown>;

/** Bounded host provenance; Opengeni-owned lineage keys are reserved. */
export type ServiceTurnInitiatorContext = TurnInitiatorContext;

export type IntegrationClientMetadata = {
  client_id: string;
  client_name: "Opengeni" | "OpenGeni";
  redirect_uris: string[];
  token_endpoint_auth_method: "none";
  grant_types: Array<"authorization_code" | "refresh_token">;
  response_types: ["code"];
};

export type SessionVisibility = "private" | "workspace";

export type SessionTenancyCreateCapabilities = {
  activated: boolean;
  canCreatePrivate: boolean;
  reason: "available" | "not_activated" | "managed_session_required" | "unavailable";
  /**
   * Who sees a new chat or schedule unless the person picks otherwise. Absent
   * from older servers, which means "workspace".
   */
  defaultVisibility?: SessionVisibility;
};

export type SessionTenancyPublicProjection = {
  visibility: SessionVisibility;
  authorityEpoch: number;
  ownedByCurrentUser: boolean;
  fork: {
    sourceVisibility: SessionVisibility;
    sourceAuthorityEpoch: number;
    forkedAt: string;
  } | null;
};

export type {
  SessionModelSettings,
  SetSessionModelSettingsRequest,
  SetSessionModelSettingsResponse,
} from "@opengeni/contracts";

export type UpdateSessionVisibilityRequest = {
  visibility: SessionVisibility;
  expectedAuthorityEpoch: number;
  idempotencyKey: string;
  /**
   * "Make private anyway": stop the chat's work in progress (the running or
   * parked response, queued messages, an active goal) as part of the change.
   * Without it such work refuses the change with reason `active_work`.
   */
  stopActiveWork?: boolean;
};

/** What still refuses a visibility change after the chat's own work stops. */
export type SessionTenancyBlocker =
  | "nonterminal_turn"
  | "nonterminal_attempt"
  | "unsettled_interruption"
  | "pending_system_update"
  | "pending_human_input"
  | "pending_tool_receipt"
  | "run_state"
  | "active_goal"
  | "capacity_waiter"
  | "active_realtime"
  | "active_scheduled_task"
  | "workspace_mutation_admission"
  | "retained_process"
  | "active_sandbox_access"
  | "shared_sandbox_group";

/**
 * What a change to Only me stops or removes when `stopActiveWork` is sent:
 * the chat's visible work and anything that carries another person's access.
 */
export type SessionVisibilityWork = {
  runningTurnCount: number;
  queuedTurnCount: number;
  activeGoal: boolean;
  /** A voice session is live in the chat. */
  liveVoice: boolean;
  /** Pending updates that carry another person's access. */
  otherPeoplePendingUpdateCount: number;
  /** Account choices for the chat that only another person may use. */
  otherPeopleAccountChoiceCount: number;
};

export type SessionVisibilityChangePreview = {
  visibility: SessionVisibility;
  targetVisibility: SessionVisibility;
  authorityEpoch: number;
  /** Nothing else refuses the change; an empty value means it just happens. */
  work: SessionVisibilityWork;
  /** @deprecated Always `null`: nothing refuses a change to Only me any more. */
  blocker: SessionTenancyBlocker | null;
};

export type UpdateSessionVisibilityResponse = {
  operationId: string;
  eventId: string | null;
  eventSequence: number | null;
  visibility: SessionVisibility;
  authorityEpoch: number;
  changed: boolean;
  replay: boolean;
  revokedGrantCount: number;
};

/** One message a share link shows: the person's or the reply, as text. */
export type SharedSessionMessage = {
  role: "user" | "assistant";
  text: string;
  /**
   * The name the chat shows for the person who sent a message, never an
   * email address or id. Absent for replies, and when the chat has no such
   * name for them.
   */
  sender?: string;
};

/** A chat's live read-only share link, as its owner sees it. */
export type SessionShareLink = {
  shareId: string;
  /** The page anyone with the link opens. */
  url: string;
  workspaceId: string;
  sessionId: string;
  title: string;
  /** Messages the link shows. */
  messageCount: number;
  createdAt: string;
  /** When the snapshot behind the link was last taken. */
  updatedAt: string;
};

/**
 * Who a chat waits on. `agent`: the agent said so (`set_waiting_on`);
 * `input`: an open question or approval, which waits on the person the turn
 * works for (`subjectId`). `person` is the name to show when known.
 */
export type SessionWaitingOn = {
  source: "agent" | "input";
  person: string | null;
  subjectId: string | null;
  reason: string | null;
  since: string;
};

export type SessionLinkKind = "pull_request" | "issue" | "thread" | "record" | "link";
export type SessionLinkProvider = "github" | "linear" | "slack" | "opengeni" | "other";

/** Something a chat works on, shown in its Linked panel. */
export type SessionLink = {
  id: string;
  url: string;
  title: string | null;
  kind: SessionLinkKind;
  provider: SessionLinkProvider;
  /** `owner/repo#number` for GitHub, the issue key for Linear, `channel/ts` for Slack. */
  ref: string | null;
  addedBy: "agent" | "person" | "automatic";
  addedAt: string;
};

/** A link's live state as the viewer can read it; null status shows the title only. */
export type SessionLinkLiveStatus = {
  state: "open" | "draft" | "merged" | "closed" | "done" | "unknown";
  label: string | null;
  title: string | null;
  checks: "passing" | "failing" | "pending" | "none" | null;
  review: "approved" | "changes_requested" | "review_required" | "none" | null;
  /** Who a Linear issue is assigned to, by name. */
  assignee?: string | null;
  /** A Slack thread's reply count. */
  replies?: number | null;
  /** When a Slack thread's last reply was posted. */
  lastReplyAt?: string | null;
};

/** The connector a viewer could connect to see a link's live status (Linear, Slack). */
export type SessionLinkConnect = { name: string; capabilityId: string | null };

export type SessionLinkWithStatus = SessionLink & {
  status: SessionLinkLiveStatus | null;
  /** Set when the viewer has no connection that can read this link. */
  connect?: SessionLinkConnect | null;
};

export type SessionLinksResponse = { links: SessionLinkWithStatus[] };

/** A person on a pull request (GitHub login). */
export type SessionPullRequestPerson = { login: string; avatarUrl: string | null };

/**
 * A linked pull request in full, for a chat's PR panel: header facts, its
 * description, changed files as structured hunks, commits, discussion and
 * checks. Lists hold at most one GitHub page (100) each.
 */
export type SessionPullRequestDetail = {
  url: string;
  owner: string;
  repo: string;
  number: number;
  title: string;
  state: "open" | "draft" | "merged" | "closed";
  author: SessionPullRequestPerson | null;
  base: string;
  head: string;
  createdAt: string | null;
  mergedAt: string | null;
  body: string | null;
  additions: number;
  deletions: number;
  changedFiles: number;
  commitCount: number;
  commentCount: number;
  /** GitHub's mergeability; null while GitHub computes it. */
  mergeable: boolean | null;
  checks: SessionLinkLiveStatus["checks"];
  review: SessionLinkLiveStatus["review"];
  files: GitFileDiff[];
  /** More files changed than are listed. */
  filesTruncated: boolean;
  commits: { sha: string; message: string; author: string | null; date: string | null }[];
  comments: {
    id: string;
    kind: "comment" | "review";
    author: SessionPullRequestPerson | null;
    body: string;
    reviewState: "approved" | "changes_requested" | "commented" | null;
    createdAt: string | null;
    url: string | null;
  }[];
  checkRuns: {
    name: string;
    state: "passing" | "failing" | "pending" | "skipped";
    url: string | null;
  }[];
};

/** `pullRequest` is null when the workspace cannot read the pull request. */
export type SessionPullRequestResponse = { pullRequest: SessionPullRequestDetail | null };

export type AddSessionLinkRequest = { url: string; title?: string; kind?: SessionLinkKind };

/** Whether the person can share a chat here, and their live link. */
export type SessionShareLinkState = {
  /** False when this deployment has turned share links off. */
  enabled: boolean;
  link: SessionShareLink | null;
};

export type SessionShareLinkList = {
  links: SessionShareLink[];
};

/** What anyone holding a share link reads, without signing in. */
export type SharedSession = {
  title: string;
  /** When the snapshot was taken. */
  sharedAt: string;
  messages: SharedSessionMessage[];
  /** Earlier messages left out to keep the snapshot within its size. */
  omittedMessageCount: number;
};

export type ForkSessionRequest = {
  idempotencyKey: string;
  visibility: SessionVisibility;
  workspaceSharedAcknowledged: boolean;
  rigId?: string | null | undefined;
};

export type ForkSessionResponse = {
  operationId: string;
  eventId: string;
  eventSequence: number;
  sessionId: string;
  workspaceId: string;
  visibility: SessionVisibility;
  authorityEpoch: 1;
  copiedHistoryItemCount: number;
  replay: boolean;
};

export type SessionBackgroundCommandActivity = {
  unavailableCount?: number | undefined;
  state: "running" | "stopping";
  count: number;
};

/** Stored reconciliation checkpoints, not a live provider probe or native ACK. */
export type SessionBackgroundCommandReconciliation = {
  lastOutcome: string | null;
  attempts: number;
  dueAt: string;
  claimedAt: string | null;
  terminalProof:
    | { outcome: "exited"; exitCode: number; observedAt: string }
    | { outcome: "lost"; exitCode: null; observedAt: string }
    | null;
};

export type SessionBackgroundCommand = {
  observationStatus?: "unavailable" | undefined;
  reconciliation?: SessionBackgroundCommandReconciliation | undefined;
  id: string;
  workspaceId: string;
  sessionId: string;
  provider: "managed" | "connected_machine";
  state: "running" | "stopping" | "exited" | "lost";
  commandPreview: string;
  commandText?: string | undefined;
  cancelRequestedAt: string | null;
  exitCode: number | null;
  settlementReason: string | null;
  startedAt: string;
  settledAt: string | null;
  updatedAt: string;
};

export type SessionBackgroundCommandListResponse = {
  commands: SessionBackgroundCommand[];
};

export type WorkspaceBackgroundCommand = SessionBackgroundCommand & {
  sessionTitle: string | null;
  machineName: string | null;
};

export type WorkspaceBackgroundCommandListResponse = {
  commands: WorkspaceBackgroundCommand[];
  nextCursor: string | null;
};

export type CancelSessionBackgroundCommandResult = {
  command: SessionBackgroundCommand;
  accepted: boolean;
};

/** Full configuration, requested explicitly with sessions:control permission. */
export type SessionConfiguration = Session;

/** Chat rendering projection. Older servers may still include configuration. */
export type ChatSession = Omit<Session, "instructions" | "skills" | "effectiveTools"> &
  Partial<Pick<Session, "instructions" | "skills" | "effectiveTools">>;
export type SessionResponseMode = "full" | "chat";

/** Why the runtime refused to start a session's next turn. */
export type SessionAdmissionBlock = {
  reason:
    | "database_claim_rejected"
    | "initiator_membership_required"
    | "personal_resource_grant_required";
  sqlState: string | null;
  retryPolicy: "explicit_recheck";
  blockedAt: string;
};

export type Session = {
  /** Detail-only dispatch evidence; delivery does not prove turn execution. */
  dispatchWait?:
    | {
        state: "pending" | "acknowledged" | "unavailable";
        attempts: number;
        nextAttemptAt: string | null;
        lastError: string | null;
      }
    | null
    | undefined;
  /** Detail-only failure evidence through lastSequence; independent of timeline paging. */
  failureDiagnostics?:
    | {
        eventId: string;
        sequence: number;
        turnId: string | null;
        occurredAt: string;
        payload: unknown;
      }
    | null
    | undefined;
  bundledSkillIds?: BundledSkillId[] | undefined;
  id: string;
  workspaceId: string;
  accountId: string;
  status: SessionStatus;
  backgroundCommandActivity?: SessionBackgroundCommandActivity | undefined;
  hasSchedules?: boolean | undefined;
  /** An active schedule targeting this session can still start a run. */
  hasUpcomingSchedules?: boolean | undefined;
  /** An active automation targeting this session will run when one of its events arrives. */
  waitingForEvents?: boolean | undefined;
  /**
   * What the automations the reader can see are waiting for before they
   * continue this session: the next scheduled run and the first event. Null
   * when none of them can start a run.
   */
  automationWait?: SessionAutomationWaitSummary | null | undefined;
  initialMessage: string;
  title: string | null;
  titleSource: "user" | "agent" | null;
  /** Display-only one-line description of what this chat is for. Never sent to the model. */
  description?: string | null | undefined;
  /** Display-only avatar. Never sent to the model. */
  avatar?: SessionAvatar | null | undefined;
  /**
   * The agent this chat was started with; null for an ordinary chat. Fixed at
   * create. Omitted by older servers.
   */
  agentId?: string | null | undefined;
  /**
   * The organization agent (Console agents) this chat runs: key, version and
   * what this chat changed. Null or omitted for every other chat.
   */
  orgAgent?: SessionOrgAgent | null | undefined;
  instructions: string | null;
  /** Immutable normalized prompt-policy role; distinct from membership roles. */
  policyRole: string | null;
  resources: ResourceRef[];
  /**
   * Repositories a person removed from this chat, newest per repository. The
   * agent can't attach one again; a person attaching it again ends its record.
   */
  removedRepositories?: SessionRemovedRepository[] | undefined;
  skills: SessionSkill[];
  tools: ToolRef[];
  toolPolicy: SessionToolPolicy;
  toolPolicyVersion: number;
  effectiveToolPolicy?: SessionEffectiveToolPolicy | undefined;
  metadata: Record<string, unknown>;
  /** Present only when session-tenancy product activation is enabled for the organization. */
  tenancy?: SessionTenancyPublicProjection | undefined;
  /** Frozen creator fact; later turns carry their own independent initiator. */
  createdBy: TurnInitiator;
  createdByContext: Record<string, unknown>;
  model: string;
  reasoningEffort: ReasoningEffort;
  latencyMode: LatencyMode;
  sandboxBackend: SandboxBackend;
  sandboxOs: SandboxOs;
  sandboxGroupId: string;
  activeSandboxId: string | null;
  activeEpoch: number;
  /** Explicit connected-machine project root; null uses the agent launch root. */
  workingDir: string | null;
  // The rig + frozen rig version this session rides (M3). Both null for a
  // rig-less session. Frozen at create; a later rig promote never moves them.
  rigId: string | null;
  rigVersionId: string | null;
  /** Workspace channel the session is filed under; null = unfiled (inbox). */
  channelId: string | null;
  firstPartyMcpPermissions: string[] | null;
  firstPartyMcpTools: FirstPartyMcpToolName[];
  /**
   * Frozen agent configuration; null for sessions created without one (legacy
   * behavior). Omitted by older servers.
   */
  agent?: ResolvedAgentConfig | null | undefined;
  /** Capability-level catalog; absent on compact chat responses, null for legacy. */
  effectiveTools?: AgentEffectiveTools | null | undefined;
  mcpServers: SessionMcpServerMetadata[];
  mcpApprovalPolicies?: Record<string, SessionMcpApprovalPolicy> | undefined;
  parentSessionId: string | null;
  /** Immutable server-authored nested-agent lineage and policy snapshot. */
  rootSessionId: string;
  /**
   * The task root's usage limit and recorded API-equivalent model usage, on
   * detail reads and create responses. Omitted by older servers and list
   * reads: omission never means "no limit".
   */
  usageLimit?: SessionUsageLimit | undefined;
  nestedAgentDepth: number;
  maxNestedAgentDepthOverride: number | null;
  effectiveMaxNestedAgentDepth: number;
  nestedAgentDepthPolicySource: "session" | "workspace" | "deployment" | "default";
  nestedAgentDepthPolicySessionId: string | null;
  createIdempotencyKey: string | null;
  temporalWorkflowId: string | null;
  activeTurnId: string | null;
  queueVersion: number;
  queueHeadPosition: number;
  queueTailPosition: number;
  effectiveControl: EffectiveSessionControl;
  /** Current durable input wait; an elapsed deadline does not prove a new turn started. */
  inputWait?: { deadlineAt: string; reason: string } | null | undefined;
  /** Who the chat waits on: the agent said so, or an open question or approval. */
  waitingOn?: SessionWaitingOn | null | undefined;
  lastSequence: number;
  /** Multi-account Codex (P1): the account this session is pinned to (null ⇒ follow workspace active). */
  codexPinnedCredentialId?: string | null;
  /** Multi-account Codex (P1): the account the most recent turn ran on (the "Running on:" indicator). */
  codexLastCredentialId?: string | null;
  /** Accepted current-turn account, separate from future session preferences. */
  codexCurrentSelection?: { credentialId: string | null; waiting: boolean } | null | undefined;
  /**
   * Frozen at create. `remote_v2` ⇒ Codex remote compaction + Codex-only model
   * admission; `portable` ⇒ plaintext compaction and free provider switching.
   */
  codexCompactionMode: "remote_v2" | "portable";
  /**
   * The `code_search` decision frozen at create. A turn gets the tool only when
   * this is true, the deployment still offers it, the workspace is not Off, and
   * the turn has POSIX compute.
   */
  codeSearchEnabled?: boolean;
  /** Personal (authenticated subject) workspace pin state, never workspace-global. */
  pinned?: boolean;
  /** Stable pin ordering key; null when this subject has not pinned the session. */
  pinnedAt?: string | null;
  /** Optimistic pin-state revision; zero represents an absent pin relation. */
  pinVersion?: number;
  /** Personal explicit acknowledgment state. */
  unread?: boolean;
  /**
   * True when this failed session's failure was consumed by its parent agent,
   * which owns the follow-up. Absent when false and on older servers.
   */
  failureHandled?: boolean | undefined;
  /**
   * True when this `requires_action` session waits only on questions it put
   * to the agent that started it, which still has them. Absent when false and
   * on older servers.
   */
  questionWithAgent?: boolean | undefined;
  /** Personal actively-working label. */
  activelyWorking?: boolean;
  /** Optimistic unread/actively-working revision. */
  attentionVersion?: number;
  /** Personal archive state. */
  archived?: boolean;
  archivedAt?: string | null;
  /**
   * Read-only imported timeline, independent of personal archive/restore state.
   * Never model-facing conversation history.
   */
  importedArchive?: { importId: string; importedAt: string; readOnly: true } | undefined;
  /**
   * Idle-session archive state and keep-live exemption, workspace-wide and
   * independent of the personal `archived` flag. Absent on older servers.
   */
  retention?: SessionRetention | undefined;
  /**
   * Whether the next turns run unattended: no person will see or answer a
   * question until the task ends. Absent on older servers (attended).
   */
  unattended?: boolean | undefined;
  /** Optimistic archive-state revision. */
  archiveVersion?: number;
  /** Server-authoritative descendant counts populated by session-list reads. */
  treeStats?:
    | {
        directChildren: number;
        totalDescendants: number;
        runningDescendants: number;
        queuedDescendants: number;
        waitingDescendants?: number | undefined;
        attentionDescendants: number;
        pausedDescendants: number;
        /** Paused descendants whose work is parked for Resume. Absent from older servers. */
        pausedWorkDescendants?: number | undefined;
        failedDescendants: number;
        unreadDescendants?: number | undefined;
        unreadFailedDescendants?: number | undefined;
        activelyWorkingDescendants?: number | undefined;
        /**
         * Earliest moment one of the counted `attentionDescendants` entered
         * `requires_action`; null when none is waiting, absent on older servers.
         */
        attentionSince?: string | null | undefined;
        /** Counts are lower bounds rather than exact totals when true. */
        truncated: boolean;
      }
    | undefined;
  /**
   * When this session's own open turn entered `requires_action`. Populated by
   * list and lineage reads for `requires_action` sessions; null otherwise.
   */
  requiresActionSince?: string | null | undefined;
  /**
   * Only on rows of a `scheduledRuns: "group"` page: this row stands for
   * `count` runs of its automation (itself included) that match the page and
   * the caller's access. `truncated` makes `count` a lower bound.
   */
  scheduledRuns?: { count: number; truncated?: true | undefined } | undefined;
  /**
   * When the agent started waiting on a still-open connection card (connect,
   * reconnect or more access) in this chat; null or absent when none is open.
   * While the session is idle it needs the person, as an approval does.
   */
  awaitingConnectionSince?: string | null | undefined;
  /**
   * Set while the runtime refuses to start this session's next turn (status
   * `requires_action`, but nothing is asked of a person). Accepted work is
   * kept; Resume or a new Send/Steer rechecks admission. Absent on older servers.
   */
  admissionBlock?: SessionAdmissionBlock | null | undefined;
  /** Agent access scope; absent on servers before the agent-access release. */
  agentAccess?: SessionAgentAccess | undefined;
  /** Opaque end-user label; null when the session carries none. */
  scopeSubjectId?: SessionScopeSubjectId | null | undefined;
  /** Memory scope; absent on servers before the agent-access release. */
  memoryScope?: SessionMemoryScope | undefined;
  createdAt: string;
  updatedAt: string;
};

/** Additive receipt returned by POST /sessions. */
export type CreateSessionResponse<S extends ChatSession = Session> = S & {
  initialTurnId: string | null;
};

export type SessionSummary = Session;

/**
 * Compact list-only record, excluding prompts and execution configuration
 * other than the model and reasoning effort shown with a row.
 */
export type SessionListEntry = Pick<
  Session,
  | "id"
  | "workspaceId"
  | "accountId"
  | "status"
  | "activeTurnId"
  | "backgroundCommandActivity"
  | "hasSchedules"
  | "hasUpcomingSchedules"
  | "waitingForEvents"
  | "automationWait"
  | "title"
  | "titleSource"
  | "description"
  | "avatar"
  | "agentId"
  | "createdBy"
  | "channelId"
  | "parentSessionId"
  | "rootSessionId"
  | "effectiveControl"
  | "inputWait"
  | "waitingOn"
  | "lastSequence"
  | "pinned"
  | "pinnedAt"
  | "pinVersion"
  | "unread"
  | "failureHandled"
  | "questionWithAgent"
  | "activelyWorking"
  | "attentionVersion"
  | "archived"
  | "archivedAt"
  | "importedArchive"
  | "retention"
  | "archiveVersion"
  | "treeStats"
  | "requiresActionSince"
  | "scheduledRuns"
  | "awaitingConnectionSince"
  | "admissionBlock"
  | "createdAt"
  | "updatedAt"
> & {
  displayTitle: string;
  renameSeed: string;
  /**
   * The automation named in `metadata.scheduledTaskId`. On a
   * `scheduledRuns: "group"` page, set only for chats the scheduler started
   * for that automation (its runs); null for any other chat.
   */
  scheduledTaskId: string | null;
  siteOrigin: { siteId: string; title: string } | null;
  /**
   * Display-only: the latest started turn's model, or the session's stored
   * default when an explicit settings change is newer or no turn has started.
   * Rows the SDK projects from an older server's full pages carry the
   * session's effective model instead. `getSession` remains authoritative for
   * the composer default.
   */
  model?: string | undefined;
  reasoningEffort?: ReasoningEffort | undefined;
  /**
   * Newest turn in execution order: the last queued turn, else the executing
   * turn, else the most recently finished one. Null when the session has no
   * turn; absent from older servers and SDK-projected full pages.
   */
  latestTurn?: SessionListLatestTurn | null | undefined;
  /**
   * What the chat is doing (`sessionActivity()` over this row's status,
   * effectiveControl and waits); a paused chat reads `paused` even while
   * a turn is held for Resume. Absent from older servers.
   */
  activity?: SessionActivity | undefined;
};

export type SessionListLatestTurn = {
  id: string;
  status: SessionTurnStatus;
  startedAt: string | null;
  finishedAt: string | null;
};
export type SessionListEntryResponse = Omit<SessionListResponse, "pinned" | "sessions"> & {
  projection: "summary";
  pinned: SessionListEntry[];
  sessions: SessionListEntry[];
};

/** Complete metadata for authorized roots and ordinary project trees. */
export type SessionListTotals = {
  needsYouCount: number;
  groups: Array<{
    channelId: string | null;
    total: number;
    /**
     * Active, unpinned top-level chats in the group: what its page
     * (`channelId`) lists of active chats with the same filters, except that
     * each automation run counts on its own and Site conversations count one
     * by one when `siteConversations` lists them. Archived chats never count,
     * whatever the page lists. `total` also counts sub-agent chats. Absent
     * from older servers.
     */
    chats?: number;
    /**
     * Only with `scheduledRuns: "group"`: the rows its page lists when it
     * folds runs, which is `chats` with each automation's runs counted once.
     * Absent otherwise, and from older servers.
     */
    foldedChats?: number;
    attention: number;
    attentionSince: string | null;
    failed: number;
    active: number;
    queued: number;
    unread: number;
    activeWork: number;
    /** Idle sessions parked on their own wake-up; already included in `active`. */
    waiting?: number;
  }>;
};

/**
 * One Site row in one project (`siteConversations: "group"`): a Site with
 * the viewer's conversations, created by a chat they list, or opened by them.
 * Counts are complete for the viewer, independent of page size.
 */
export type SiteConversationGroup = {
  siteId: string;
  channelId: string | null;
  /** The Site's current title when the viewer can read it, else its creation label. */
  title: string;
  /** Root conversations in the group; 0 for a Site with none yet. */
  conversations: number;
  /** When the Site last got a new published version (creation is the first); for a viewer who cannot read the Site, when its first conversation here started. Its conversations, the chats that made it and opening it never move it. */
  updatedAt: string;
  /** Creation time of the group's newest conversation, else of the Site. */
  createdAt: string;
  total: number;
  attention: number;
  attentionSince: string | null;
  failed: number;
  active: number;
  queued: number;
  waiting: number;
  unread: number;
  activeWork: number;
  /** This person pinned the Site in their sidebar. Absent when not pinned. */
  pinned?: true;
  pinnedAt?: string | null;
};

export type SessionListResponse<S extends ChatSession = Session> = {
  totals?: SessionListTotals;
  needsYouOnly?: true;
  /** Receipt for the read-only (archived idle session) filter. */
  contentArchivedOnly?: true;
  /** Receipt for the started-or-messaged-by-you filter. */
  mineOnly?: true;
  /** Receipt for the `sessionIds` selection; older servers ignore that filter. */
  sessionIdsApplied?: true;
  pinned: S[];
  /** True when the server omitted older pins from its bounded pinned section. */
  pinnedTruncated?: boolean;
  /** Present only when the server recognized and applied additive list filters. */
  filtersApplied?: true;
  /** Effective server ordering. Name: ASCII-space trim, ASCII case fold,
   * UTF-8 byte order, id ASC. Date keys and id ties are DESC. */
  sortBy?: "updatedAt" | "createdAt" | "name" | "archivedAt";
  archiveStatus?: "active" | "archived" | "all";
  /** Server-resolved Site origin filter, when requested. */
  originSiteId?: string;
  /** Server-resolved Site access filter, when requested. */
  siteAccessId?: string;
  /** Receipt for the requested Site conversation mode. */
  siteConversations?: "include" | "group";
  /** Complete Site rows for a `group` root page, newest activity first. */
  siteGroups?: SiteConversationGroup[];
  /** True when Site rows beyond the server bound were omitted. */
  siteGroupsTruncated?: true;
  /**
   * Receipt for `scheduledRuns: "group"`: runs of one automation are one row
   * and the cursor pages by rows. Absent from older servers, which list every run.
   */
  scheduledRuns?: "group";
  /** Receipt for the `scheduledTaskId` filter; absent from older servers. */
  scheduledTaskId?: string;
  sessions: S[];
  nextCursor: string | null;
};

export type WorkClaimSubjectType =
  | "repository"
  | "branch"
  | "pull_request"
  | "issue"
  | "artifact"
  | "release"
  | "ci_run"
  | "other";

export type WorkClaimDiscoverySummary = {
  id: string;
  sessionId: string;
  subject: {
    namespace: string;
    type: WorkClaimSubjectType;
    canonicalKey: string;
    displayLabel: string | null;
  };
  role: "working" | "reviewing" | "monitoring" | "delivering";
  state: "active" | "released" | "superseded" | "stale";
  revision: number;
  provenance:
    | "explicit_agent"
    | "user_api"
    | "trusted_integration"
    | "session_resource"
    | "system_lifecycle";
  version: {
    kind:
      | "git_commit"
      | "branch_head"
      | "pull_request_head"
      | "artifact_version"
      | "release_version"
      | "ci_run"
      | "other";
    value: string;
  } | null;
  observedAt: string;
  updatedAt: string;
  settledAt: string | null;
};

export type WorkDiscoveryProjection = {
  claims: WorkClaimDiscoverySummary[];
  claimsTruncated: boolean;
  match: {
    class: "exact_subject" | "title" | "goal" | "fuzzy";
    field: "subject" | "title" | "goal" | "claim_key" | "claim_label";
    scoreBand: "exact" | "strong" | "related";
    claimId: string | null;
  } | null;
  possibleOverlap: boolean;
  advisoryOnly: true;
  noAdditionalAccess: true;
};

/** Compact, bounded session projection for workspace agent-topology browsers. */
export type AgentTopologySession = {
  id: string;
  title: string | null;
  titleTruncated: boolean;
  parentSessionId: string | null;
  rootSessionId: string;
  nestedAgentDepth: number;
  ancestorPath: Array<{
    id: string;
    title: string | null;
    titleTruncated: boolean;
  }>;
  status: SessionStatus;
  goal: {
    status: SessionGoalStatus;
    summary: string;
    summaryTruncated: boolean;
  } | null;
  pause: {
    state: "active" | "paused";
    additionalBlockerCount: number;
    source: {
      kind: "session" | "workspace";
      sessionId?: string | undefined;
      displayName: string;
      displayNameTruncated: boolean;
    } | null;
  };
  children: {
    directChildren: number;
    totalDescendants: number;
    runningDescendants: number;
    queuedDescendants: number;
    attentionDescendants: number;
    pausedDescendants: number;
    failedDescendants: number;
    truncated: boolean;
  };
  relatedWork: WorkDiscoveryProjection;
  createdAt: string;
  updatedAt: string;
};

export type AgentTopologyPageResponse = {
  sessions: AgentTopologySession[];
  total: number;
  hasMore: boolean;
  /** Operator rollout decision for human advisory presentation. */
  humanAdvisoriesEnabled?: boolean | undefined;
  nextCursor: string | null;
};

export type UpdateSessionPinRequest = {
  pinned: boolean;
  expectedVersion?: number;
};

export type UpdateSessionAttentionRequest = {
  unread?: boolean;
  acknowledgedThroughSequence?: number;
  activelyWorking?: boolean;
  expectedVersion?: number;
};

/**
 * Idle-session archive state. `archive` is null while the session is live; an
 * archived session keeps its readable timeline but is read-only.
 */
export type SessionRetention = {
  /** Never archive this session, however long it stays idle. */
  keepLive: boolean;
  archive: {
    state: "archiving" | "archived";
    archivedAt: string | null;
    /** Someone restored the chat; its stored content is being put back. */
    restoring?: true | undefined;
  } | null;
};

export type UpdateSessionRetentionRequest = {
  keepLive: boolean;
};

/** Turn a chat's unattended mode on or off from its next turn. */
export type UpdateSessionUnattendedRequest = {
  unattended: boolean;
};

/**
 * `archived: true` archives a root chat and its sub-chats; it is refused
 * (409 `session_archive_blocked`, blockers of kind `active_sub_chat`) while a
 * sub-chat is still in use, unless each is listed in `confirmActiveSubChats`.
 * `archived: false` brings the chat back at any time: exactly as it was within
 * the undo window, and later with stored content restored in the background.
 */
export type UpdateSessionArchiveRequest = {
  archived: boolean;
  /** Ids of sub-chats still in use to archive (and stop) too. */
  confirmActiveSubChats?: string[];
  /** Ignored; kept for older clients. */
  clientEventId?: string;
  /** Ignored; there is one kind of archive. Kept for older clients. */
  mode?: "pause_and_archive" | "hide_for_me";
  /** Ignored; archiving stops running work itself. Kept for older clients. */
  confirmPause?: boolean;
  /** Ignored; kept for older clients. */
  expectedVersion?: number;
};

export type LineageNode<S extends ChatSession = Session> = {
  session: S;
  children: LineageNode<S>[];
};

export type SessionLineageResponse<S extends ChatSession = Session> = {
  sessionHasSchedules?: boolean | undefined;
  sessionHasUpcomingSchedules?: boolean | undefined;
  sessionWaitingForEvents?: boolean | undefined;
  /** What the automations continuing the requested session are waiting for. */
  sessionAutomationWait?: SessionAutomationWaitSummary | null | undefined;
  ancestors: S[];
  children: LineageNode<S>[];
  truncated: boolean;
};

export type ChatCreateSessionResponse = CreateSessionResponse<ChatSession>;
export type ChatSessionListResponse = SessionListResponse<ChatSession>;
export type ChatSessionLineageResponse = SessionLineageResponse<ChatSession>;
export type ChatLineageNode = LineageNode<ChatSession>;

export type SessionTurnStatus =
  | "queued"
  | "running"
  | "requires_action"
  | "recovering"
  | "waiting_capacity"
  | "completed"
  | "failed"
  | "cancelled"
  | "superseded"
  | "withdrawn_for_edit";

export type SessionTurnSource =
  | "user"
  | "scheduled_task"
  | "api"
  | "goal"
  | "system"
  | "compaction";

export type TimelineAnnotationSourceKind = "user_message" | "assistant_message" | "tool_output";

export type TimelineAnnotationSourceEventType =
  | "user.message"
  | "agent.message.completed"
  | "agent.toolCall.output";

export type TimelineAnnotationSource = {
  kind: TimelineAnnotationSourceKind;
  eventId: string;
  eventType: TimelineAnnotationSourceEventType;
  sequence: number;
  turnId: string | null;
  startOffset: number;
  endOffset: number;
  contextBefore: string;
  contextAfter: string;
  label?: string | undefined;
};

export type DraftTimelineAnnotation = {
  id: string;
  source: TimelineAnnotationSource;
  quote: string;
  note: string;
};

export type SubmittedTimelineAnnotation = DraftTimelineAnnotation;

export type TimelineAnnotation = DraftTimelineAnnotation & {
  ordinal: number;
};

export const PERSONAL_RESOURCE_SHARED_OUTPUT_WARNING_VERSION = 1 as const;
export const PERSONAL_RESOURCE_SHARED_OUTPUT_WARNING =
  "Personal resources used in a workspace-shared session may influence outputs visible to other workspace members. The underlying credentials and secret values are not shared by the attachment itself.";

export type PersonalResourceAttachmentIntent = {
  mode: "once" | "session" | "always";
  expectedAuthorityEpoch?: number | undefined;
  workspaceSharedAcknowledged?: boolean | undefined;
  sharedOutputWarningVersion: 1;
};

export type PersonalResourceAttachmentSummary = {
  mode: "once" | "session" | "always";
  context: "user_private" | "workspace_shared";
  resourceCount: number;
  resourceKinds: Array<"variable_set" | "rig" | "connected_machine">;
  sharedOutputWarningVersion: 1;
};

/**
 * The Opengeni credits one turn charged: `usage` on the payload of its
 * terminal event (`turn.completed`, `turn.failed`, `turn.cancelled`,
 * `turn.superseded`), on the turn webhooks' `data`, and on turns from
 * `listTurns`. Amounts are integer USD micros (1,000,000 = $1).
 *
 * `creditsMicros` is the total: model calls (title and compaction calls made
 * within the turn too), web search, image generation, the bring-your-own-key
 * platform fee and anything else. Subscription and customer-key calls cost 0
 * apart from that fee. It is `null` when a charge of the turn has no recorded
 * price, never a false 0. `breakdown` splits the known amounts by kind.
 * Sub-agents are separate sessions and report on their own turn events.
 */
export type TurnUsage = {
  creditsMicros: number | null;
  tokens: { input: number; output: number };
  breakdown: { model: number; webSearch: number; imageGeneration: number; other: number };
};

export type SessionTurn = {
  id: string;
  workspaceId: string;
  sessionId: string;
  triggerEventId: string;
  temporalWorkflowId: string;
  status: SessionTurnStatus;
  source: SessionTurnSource;
  position: number;
  prompt: string;
  annotations?: TimelineAnnotation[] | undefined;
  resources: ResourceRef[];
  tools: ToolRef[];
  toolsProvided?: boolean | undefined;
  model: string;
  reasoningEffort: ReasoningEffort;
  latencyMode: LatencyMode;
  sandboxBackend: SandboxBackend;
  sandboxOs: SandboxOs | null;
  metadata: Record<string, unknown>;
  version: number;
  executionGeneration: number;
  activeAttemptId: string | null;
  lineage: Record<string, unknown>;
  initiator: TurnInitiator;
  initiatorContext: Record<string, unknown>;
  personalConnections?: McpPersonalConnectionSummary[] | undefined;
  personalResources?: PersonalResourceAttachmentSummary | null | undefined;
  cancelledBy?: string | null;
  cancelReason?: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  createdAt: string;
  updatedAt: string;
  /**
   * The credits this turn charged, from its terminal event. Null while it
   * runs and on turns from before this field existed.
   */
  usage?: TurnUsage | null | undefined;
};

export type HumanInputQuestionKind = "text" | "single_select" | "multi_select" | "secret";

/** Options for a generated password (see `@opengeni/contracts` GeneratePasswordSpec). */
export type GeneratePasswordSpec = {
  length?: number | undefined;
  lowercase?: boolean | undefined;
  uppercase?: boolean | undefined;
  digits?: boolean | undefined;
  symbols?: boolean | undefined;
  symbolSet?: string | undefined;
  excludeAmbiguous?: boolean | undefined;
  requireEachClass?: boolean | undefined;
};

export type HumanInputSecretSaveTo = "user" | "task" | "workspace";

/** A secret question's spec; the value is saved to a vault, never to the response. */
export type HumanInputSecretSpec = {
  item: string;
  field?: string | undefined;
  fieldKind?: "concealed" | "totp" | "text" | undefined;
  itemType?: "login" | "api_key" | "note" | "card" | "identity" | "ssh_key" | undefined;
  username?: { prompt: string; value?: string | null | undefined } | null | undefined;
  website?: string | null | undefined;
  looksLike?: string | null | undefined;
  pattern?: string | null | undefined;
  saveTo?: HumanInputSecretSaveTo | undefined;
  vault?: string | null | undefined;
  allowGenerate?: boolean | undefined;
  generate?: GeneratePasswordSpec | null | undefined;
  autocomplete?: "current-password" | "new-password" | "one-time-code" | "off" | undefined;
};

/** Write-only secret value for one secret question: exactly one of `value` or `generate`. */
export type HumanInputSecretAnswer = {
  questionId: string;
  value?: string | undefined;
  generate?: GeneratePasswordSpec | undefined;
  username?: string | undefined;
  saveTo: HumanInputSecretSaveTo;
  vaultId?: string | undefined;
};

/** What the agent and timeline see for an answered secret question. */
export type HumanInputSecretAnswerResult = {
  reference: string;
  username: string | null;
  vaultName: string;
  itemName: string;
  saveTo: HumanInputSecretSaveTo;
};

export type HumanInputOption = {
  id: string;
  label: string;
  description?: string | null | undefined;
  /** The agent's suggestion; mark it, never pre-select it. */
  recommended?: boolean | null | undefined;
  /** A short sample of what the option produces, shown as-is (monospace). */
  preview?: string | null | undefined;
};

export type SkillReviewReference = {
  removalOperationId?: string | undefined;
  sourceOperationId: string;
  skillId: string;
  revisionId: string;
  expectedRevisionId: string | null;
  expectedScopeVersion: number;
};

export type HumanInputQuestion = {
  skillReview?: SkillReviewReference | null | undefined;
  id: string;
  kind: HumanInputQuestionKind;
  prompt: string;
  label?: string | null | undefined;
  helpText?: string | null | undefined;
  options: HumanInputOption[];
  /** Required exactly when `kind` is "secret"; null otherwise. */
  secret?: HumanInputSecretSpec | null | undefined;
  required: boolean;
  /**
   * A yes/no decision: a single_select with exactly two options, the action
   * first and the way out second, answered with two buttons.
   */
  confirm?: boolean | null | undefined;
  allowOther: boolean;
  validation?:
    | {
        minSelections?: number | null | undefined;
        maxSelections?: number | null | undefined;
      }
    | null
    | undefined;
};

export type HumanInputAnswer = {
  questionId: string;
  values: string[];
  other?: string | null | undefined;
  /** Secret questions: the saved reference, never the value. */
  secret?: HumanInputSecretAnswerResult | undefined;
};

export type HumanInputResponse =
  | { outcome: "answered"; answers: HumanInputAnswer[] }
  /** `agentDecides`: the person chose "Let the agent decide". */
  | { outcome: "skipped"; agentDecides?: true | undefined }
  | { outcome: "expired" | "cancelled" };

export type SubmitHumanInputResponseRequest =
  | {
      outcome: "answered";
      answers: HumanInputAnswer[];
      /** Write-only secret values; never echoed in events or responses. */
      secretAnswers?: HumanInputSecretAnswer[] | undefined;
    }
  /**
   * `agentDecides`: "Let the agent decide". The asking agent makes its own best
   * choice; accepted even when the request does not allow an ordinary skip, but
   * never for secret questions, Skill reviews or secret approvals.
   */
  | { outcome: "skipped"; agentDecides?: true | undefined };

export type SessionHumanInputRequest = {
  id: string;
  workspaceId: string;
  sessionId: string;
  turnId: string;
  turnGeneration: number;
  creationAttemptId: string;
  toolCallId: string;
  status: "pending" | "answered" | "skipped" | "expired" | "cancelled";
  /**
   * `secret_use_approval`: Opengeni's own approval card for a blocked secret
   * use, answerable after its turn ends. Absent from older servers, meaning
   * `tool_call`.
   */
  origin?: "tool_call" | "secret_use_approval" | undefined;
  questions: HumanInputQuestion[];
  /** Allowed destinations for a pending secret answer under this reader's authority. */
  secretSaveTargets?: HumanInputSecretSaveTo[] | undefined;
  allowSkip: boolean;
  response: HumanInputResponse | null;
  respondedBy: string | null;
  respondedAt: string | null;
  expiresAt: string | null;
  createdAt: string;
  updatedAt: string;
};

export const SESSION_EVENT_TYPES = [
  "usage.threshold_reached",
  "usage.exhausted",
  "usage.period_reset",
  "session.created",
  "session.variable_sets.updated",
  "session.runtime.configured",
  // Defensive bounded projection for malformed/legacy oversized envelopes.
  "session.event.envelope_omitted",
  "session.status.changed",
  "session.realtime.started",
  "session.realtime.ended",
  "session.requiresAction",
  "session.humanInput.requested",
  "session.notification.posted",
  "session.notification.withdrawn",
  "session.agentCall.ringing",
  "session.agentCall.settled",
  "session.context.compaction.requested",
  "session.context.compaction.started",
  "session.context.compacted",
  "session.context.compaction.skipped",
  "session.context.cleared",
  "user.message",
  "user.pause",
  "user.approvalDecision",
  "user.humanInputResponse",
  "turn.queued",
  "turn.started",
  "turn.completed",
  "turn.failed",
  "turn.cancelled",
  "turn.superseded",
  "turn.recovery.requested",
  "turn.dispatch.expired",
  "turn.capacity_waiting",
  "turn.startup.phase.started",
  "turn.startup.phase.completed",
  "turn.startup.phase.failed",
  "agent.message.delta",
  "agent.message.completed",
  "agent.reasoning.delta",
  "agent.toolCall.created",
  "agent.toolCall.output",
  "agent.model.request",
  "agent.model.usage",
  "tool.auth_needed",
  "tool.discovery_card",
  "credential.auth_needed",
  "agent.updated",
  "rig.setup.started",
  "rig.setup.completed",
  "rig.setup.skipped",
  "rig.setup.failed",
  "sandbox.operation.started",
  "sandbox.operation.completed",
  "sandbox.operation.failed",
  "sandbox.recovery.selected",
  "sandbox.card_required",
  "session.command.backgrounded",
  "session.command.finished",
  "session.wait.started",
  "session.wait.finished",
  "sandbox.command.output.delta",
  "artifact.created",
  "knowledge.confirmation.recovered",
  "instruction.confirmation.recovered",
  "knowledge.source.prepared",
  "knowledge.source.failed",
  "goal.set",
  "goal.updated",
  "goal.progress",
  "goal.rewrite.proposed",
  "goal.rewrite.rejected",
  "goal.completed",
  "goal.paused",
  "goal.resumed",
  "goal.cleared",
  "goal.held",
  "goal.continuation",
  "system.update.pending",
  "system.update.delivered",
  "system.update.superseded",
  "system.update.cancelled",
  "system.update.settled",
  "session.control.paused",
  "session.control.resumed",
  "session.control.steer_requested",
  "workspace.inference.paused",
  "workspace.inference.resumed",
  "session.queue.changed",
  "session.queue.prompt.cancelled",
  "session.queue.history",
  "turn.event.rejected_late",
  "memory.saved",
  "memory.corrected",
  // Channel-B desktop pixel-plane signals (mirror of contracts SessionEventType;
  // the contract-parity test asserts sorted equality).
  "stream.url.rotated",
  "stream.opened",
  "stream.closed",
  "stream.revoked",
  // Channel-B recording signals (P4.3 — "agent films itself proving the fix").
  "recording.started",
  "recording.available",
  "recording.failed",
  // Channel-A structured-service notifications (P4.4; mirror of contracts
  // SessionEventType — the contract-parity test asserts sorted equality).
  "fs.changed",
  "git.changed",
  "terminal.pty.started",
  "terminal.pty.output.delta",
  "terminal.pty.exited",
  "session.title_set",
  "session.profile_set",
  "session.waiting_on.changed",
  "session.links.changed",
  "session.agent_setup.changed",
  "session.visibility.changed",
  "session.personal_resources.attached",
  "session.mcp.approval_policy.updated",
  "session.tool_policy.updated",
  "session.agent.updated",
  "session.skills.updated",
  "session.resources.removed",
  "session.resources.added",
  // An organization agent's tool server has no usable login for this turn.
  "session.tool_server.unavailable",
  "session.model_settings.updated",
  // An authorized person or host changed the task root's usage limit.
  "session.usage_limit.updated",
  // Multi-account Codex (P1): the session's inference account changed.
  "codex.account.switched",
  "subscription.account.selected",
  "subscription.account.switched",
  "codex.account.selection.changed",
  // A person chose the session's account (any provider) or returned it to
  // automatic placement.
  "model_account.selection.changed",
  // credential allocator metadata-only per-turn credential selection audit.
  "codex.credential.selected",
  // Bounded, identity-free deterministic shadow/replay decision.
  "codex.fleet.decision",
  // credential allocator durable zero-capacity wait lifecycle. These are system/runtime
  // events, never synthetic user messages.
  "codex.capacity.waiting",
  "codex.capacity.resumed",
  "codex.capacity.superseded",
  // Sandbox durability observability (mirror of contracts SessionEventType):
  // box lifecycle + manifest-env drift, attributable from the DB alone.
  "sandbox.box.created",
  "sandbox.box.lost",
  "sandbox.box.terminated",
  "sandbox.box.snapshot",
  "sandbox.env.drift",
  // Active-sandbox pointer reconcile (issue #341; announce-only; mirror of contracts
  // SessionEventType — the contract-parity test asserts sorted equality).
  "session.route.reconciled",
  // Workbench v2 turn-end workspace capture (announce-only; mirror of contracts
  // SessionEventType — the contract-parity test asserts sorted equality).
  "workspace.revision.captured",
  "workspace.revision.degraded",
  // Connected Machine op-outcome observability (announce-only, quiet; mirror of
  // contracts SessionEventType — the contract-parity test asserts sorted equality).
  "machine.op.failed",
  "machine.op.recovered",
  // Connected Machine link-plane observability (announce-only, quiet; mirror of
  // contracts SessionEventType — the contract-parity test asserts sorted equality).
  "machine.link.lost",
  "machine.link.restored",
  "machine.runner.restarted",
] as const;

export type KnownSessionEventType = (typeof SESSION_EVENT_TYPES)[number];

/**
 * Event types the SDK knows about today, kept open so a newer Opengeni server
 * can introduce event types without breaking older SDK consumers.
 */
export type SessionEventType = KnownSessionEventType | (string & {});

export type SessionEvent = {
  id: string;
  workspaceId: string;
  sessionId: string;
  /** Per-session sequence number: positive, contiguous, strictly increasing. */
  sequence: number;
  /** Server-owned durable high-water mark for a synthetic compact event. */
  coveredThrough?: number | undefined;
  type: SessionEventType;
  payload: unknown;
  occurredAt: string;
  clientEventId?: string | null | undefined;
  turnId?: string | null | undefined;
  turnGeneration?: number | null | undefined;
  turnAttemptId?: string | null | undefined;
  turnAssociation?: "current" | "late_rejected" | "duplicate" | null | undefined;
  duplicateOfEventId?: string | null | undefined;
  duplicateReason?: string | null | undefined;
};

export type SessionEventSemanticClass =
  | "control"
  | "terminal"
  | "failure"
  | "checkpoint"
  | "tool_receipt"
  | "provider_account";
export type SessionEventLatestClass = SessionEventSemanticClass | "receipt";
export type SessionEventPayloadMode = "none" | "summary" | "full";
export type SessionEventReadMode = "monitoring" | "forensic";
export type SessionEventReadDirection = "after" | "before";
export type SessionEventResultMode = "events" | "compact";

type SessionEventListCommonOptions = {
  after?: number;
  before?: number;
  limit?: number;
  compact?: boolean;
  mode?: SessionEventReadMode;
  direction?: SessionEventReadDirection;
  payloadMode?: SessionEventPayloadMode;
  resultMode?: "events";
  /**
   * With `excludeTypes` containing `agent.toolCall.created`, keep the created
   * rows of presented tools (images, published files, Skill changes). Servers
   * that predate this option ignore it and apply the plain type filter; a
   * server that applies it reports `SessionEventPage.conversationFilter`.
   */
  presentedToolCalls?: "include";
  /**
   * With `payloadMode: "full"`, return large `agent.toolCall.output` payloads
   * as bounded previews carrying an `outputPreview` fact (see
   * {@link SessionEventToolOutputPreview}). Read one row's exact output with
   * an ordinary full read around its sequence. Servers that predate this
   * option ignore it and return exact outputs.
   */
  toolOutputs?: "preview";
  /** Stop this read when the caller stops waiting for it. */
  signal?: AbortSignal | undefined;
};

/**
 * The fact a previewed `agent.toolCall.output` payload carries in
 * `payload.outputPreview`. `structured` keeps the output's shape with long
 * strings shortened to their head and tail around an omission marker; `text`
 * replaces the output with the head and tail of its text.
 */
export type SessionEventToolOutputPreview = {
  truncated: true;
  reason: "tool_output_preview";
  shape: "structured" | "text";
  originalBytes: number;
  previewBytes: number;
};

export type SessionEventListOptions = SessionEventListCommonOptions &
  (
    | {
        latest?: never;
        includeTypes?: SessionEventType[];
        excludeTypes?: SessionEventType[];
        includeClasses?: SessionEventSemanticClass[];
        excludeClasses?: SessionEventSemanticClass[];
      }
    | {
        /** Exclusive lookup for the newest event in exactly this semantic class. */
        latest: SessionEventLatestClass;
        includeTypes?: never;
        excludeTypes?: never;
        includeClasses?: never;
        excludeClasses?: never;
      }
  );

export type SessionEventCompactResult = {
  version: 1;
  semanticClass: SessionEventSemanticClass;
  source: {
    id: string;
    type: SessionEventType;
    sequence: number;
    occurredAt: string;
    turnId: string | null;
    turnGeneration: number | null;
    turnAttemptId: string | null;
    turnAssociation: SessionEvent["turnAssociation"];
  };
  id: string;
  type: SessionEventType;
  sequence: number;
  occurredAt: string;
  turnId: string | null;
  turnGeneration: number | null;
  turnAttemptId: string | null;
  turnAssociation: SessionEvent["turnAssociation"];
  coveredSequence: { first: number; last: number };
  status:
    | "completed"
    | "failed"
    | "cancelled"
    | "superseded"
    | "checkpoint"
    | "receipt"
    | "unknown";
  text: string | null;
  output: unknown;
  result: unknown;
  failure: {
    error: string | null;
    code: string | null;
    retryable: boolean | null;
    recovery: string | null;
  } | null;
  checkpoint: unknown;
  receipt: unknown;
  truncation: {
    truncated: boolean;
    fields: string[];
    originalBytes: number | null;
    deliveredBytes: number;
  };
};

export type SessionEventCompactResultOptions = {
  latest: SessionEventLatestClass;
  resultMode: "compact";
  mode?: SessionEventReadMode;
  payloadMode?: SessionEventPayloadMode;
};

export type SessionEventPage = {
  events: SessionEvent[];
  mode: SessionEventReadMode;
  payloadMode: SessionEventPayloadMode;
  direction: SessionEventReadDirection;
  bytes: number;
  maxBytes: number;
  truncated: boolean;
  hasMore: boolean;
  truncatedBy: "count" | "bytes" | "http_bytes" | null;
  coveredSequence: { first: number; last: number } | null;
  nextAfter: number | null;
  nextBefore: number | null;
  forensicExact: boolean;
  /**
   * The conversation-filter version the server applied to a
   * `presentedToolCalls: "include"` read (see
   * `SESSION_EVENT_CONVERSATION_FILTER_VERSION`), or null when it announced
   * none: an older server may have ignored `presentedToolCalls`.
   */
  conversationFilter?: number | null;
};

export type ToolAuthNeededPayload = {
  serverId: string;
  /** Configured connector for recovery; serverId retains the execution alias. */
  canonicalServerId?: string | undefined;
  /** Scope of the exact failed account, not the canonical catalog default. */
  connectionSubjectScope?: "workspace" | "subject" | undefined;
  toolName?: string | null | undefined;
  providerDomain: string;
  provider?: string | undefined;
  connectionId?: string | null | undefined;
  authoritySource?: "host" | undefined;
  reason:
    | "missing_connection"
    | "expired"
    | "insufficient_scope"
    | "refresh_failed"
    | "personal_authority_unavailable"
    | "unsupported_auth"
    | "resource_scope_unavailable"
    | "designated_credential_unavailable"
    | "account_scope_fixed";
  hostReason?:
    | "missing_connection"
    | "expired"
    | "insufficient_scope"
    | "refresh_failed"
    | "personal_authority_unavailable"
    | "unsupported_auth"
    | "resource_scope_unavailable"
    | "designated_credential_unavailable"
    | "account_scope_fixed"
    | undefined;
  /**
   * Exact account reason beside the legacy-safe `unsupported_auth`: the
   * connected account cannot get the access this tool needs (`scopes`), so no
   * step-up is offered.
   */
  accountReason?: "account_scope_fixed" | undefined;
  scopes?: string[] | undefined;
  resource?: string | undefined;
  selectedResources?: Array<{ id: string; kind: "repository" }> | undefined;
  authorizationUrl?: string | undefined;
  subjectId?: string | null | undefined;
  capability?:
    | {
        id: string;
        name: string;
        kind: CapabilityKind;
        source: CapabilitySource;
        action: "connect" | "add_credentials" | "enable";
        rationale: string;
        requiredVariables: string[];
        /** Values the person enters on the card before connecting; `value` is the agent's prefill. */
        inputs?:
          | Array<{
              id: string;
              label: string;
              placeholder?: string | undefined;
              value?: string | undefined;
            }>
          | undefined;
      }
    | undefined;
  /** Agent suggestion; never a connection or permission grant. */
  setupRequest?:
    | {
        kind: "mcp";
        ownership?: "personal" | "workspace" | undefined;
        mcpSetup?: import("@opengeni/contracts/prepared-mcp-setup").PreparedMcpSetup | undefined;
        name: string;
        endpointUrl: string;
        rationale: string;
      }
    | undefined;
  /** The Connected Machine the agent asked for; names the request, grants nothing. */
  requestedSandboxId?: string | undefined;
  /** `chrome`: a Connected Machine card posted because the agent needs the person's own Chrome. */
  purpose?: "chrome" | undefined;
};

// Payload shapes for the high-traffic event types. `SessionEvent.payload` is
// `unknown` on the wire; these are the documented shapes producers emit today.
export type AgentTextDeltaPayload = { text: string };
export type AgentMessageCompletedPayload = { text: string };
export type AgentToolCallCreatedPayload = {
  id: string | null;
  name: string;
  arguments: unknown;
  raw?: unknown | undefined;
  /**
   * Content-free analytics family: an Opengeni first-party tool name,
   * `integration:<reviewed domain>`, or `custom`. Absent when unclassified.
   */
  toolFamily?: string | undefined;
};
export type AgentToolCallOutputPayload = { id: string | null; output: unknown };
export type SessionStatusChangedPayload = { status: SessionStatus };

// Adaptive-fleet shadow event. This is the typed, identity-free view
// consumed by UI/manager tooling; the durable replay record also contains the
// complete normalized policy/input needed for offline deterministic replay.
export type CodexFleetConfidence = "unknown" | "low" | "medium" | "high";
export type CodexFleetCacheState = "unknown" | "healthy" | "collapsed";
export type CodexFleetShadowComparison =
  | "match"
  | "different_candidate"
  | "different_outcome"
  | "not_comparable_truncated";
export type CodexFleetDecisionScore = {
  candidateKey: string;
  eligible: boolean;
  rejectionReason:
    | "allocator_disabled"
    | "unavailable"
    | "cooling"
    | "quota_ceiling"
    | "overlay_isolation"
    | null;
  quotaPressure: number;
  leasePressure: number;
  observedBurnPressure: number;
  inferredBurnPressure: number;
  runwayPressure: number;
  uncertaintyPressure: number;
  cacheAffinityBenefit: number;
  cacheState: CodexFleetCacheState;
  overlayPreferenceBenefit: number;
  total: number;
  confidence: CodexFleetConfidence;
};
export type CodexFleetDecisionEventPayload = {
  schemaVersion: 1;
  mode: "shadow";
  actual: {
    outcome: "selected" | "waiting" | "none";
    candidateKey: string | null;
    reason:
      | "lease_reused"
      | "pin"
      | "rotation"
      | "active"
      | "all_capped"
      | "allocator_disabled"
      | "none";
  };
  comparison: CodexFleetShadowComparison;
  replay: {
    schemaVersion: 1;
    policyVersion: "adaptive-shadow-v1";
    mode: "shadow";
    input: { candidates: Array<{ key: string }> } & Record<string, unknown>;
    truncatedCandidateCount: number;
    inputFingerprint: string;
    decisionFingerprint: string;
    decision: {
      outcome: "selected" | "paced" | "none";
      selectedCandidateKey: string | null;
      reason:
        | "fenced_in_flight"
        | "fenced_candidate_missing"
        | "admission_paced"
        | "no_eligible_candidate"
        | "overlay_isolated_empty"
        | "best_score"
        | "affinity_best"
        | "hysteresis_hold";
      admission: {
        outcome: "admit" | "pace";
        reason:
          | "fenced_in_flight"
          | "pacing_disabled"
          | "capacity_unknown"
          | "capacity_available"
          | "work_conserving_borrow"
          | "manager_priority"
          | "standard_starvation_bound"
          | "capacity_saturated"
          | "emergency_fuse";
        borrowedIdleCapacity: boolean;
      };
      borrowedOverlayCapacity: boolean;
      strandedEligibleCount: number;
      confidence: CodexFleetConfidence;
      scores: CodexFleetDecisionScore[];
    };
  } & Record<string, unknown>;
};

// Recording payloads (P4.3 — plain TS mirror of the contracts Zod schemas).
// These are TYPES, not Zod (F15), so ordinary SDK entries remain runtime-clean.
// The contract-parity test asserts the event-type literals; these shapes
// document the wire payloads.
export type RecordingMode = "manual" | "on-turn" | "on-verify";
export type RecordingCodec = "h264-mp4" | "vp9-webm";
export type RecordingContentType = "video/mp4" | "video/webm";
export type RecordingFailedReason =
  | "ffmpeg-error"
  | "box-death"
  | "box-rollover"
  | "upload-failed"
  | "max-bytes-exceeded"
  | "display-unavailable";

export type RecordingStartedPayload = {
  recordingId: string;
  turnId: string | null;
  mode: RecordingMode;
  codec: RecordingCodec;
  dimensions: [number, number];
  framerate: number;
  startedAt: string;
  reason?: string | null | undefined;
};
export type RecordingAvailablePayload = {
  recordingId: string;
  turnId: string | null;
  codec: RecordingCodec;
  contentType: RecordingContentType;
  storageKey: string;
  durationSeconds: number | null;
  sizeBytes: number;
  dimensions: [number, number];
};
export type RecordingFailedPayload = {
  recordingId: string;
  turnId: string | null;
  reason: RecordingFailedReason;
  detail?: string | null | undefined;
};

// ── Channel-A structured services (P4.4) — hand-written wire mirrors ─────────

// A1 notification payloads.
export type SandboxCommandOutputDeltaPayload = {
  stream: "stdout" | "stderr";
  chunk: string;
  commandId?: string | undefined;
  seq?: number | undefined;
};
export type FsChangeKind = "created" | "modified" | "deleted" | "renamed";
export type FsChangedPayload = {
  changes: {
    path: string;
    kind: FsChangeKind;
    isDir: boolean;
    sizeBytes: number | null;
    oldPath?: string | undefined;
  }[];
  source: "write" | "watch" | "agent";
  revision: number;
  leaseEpoch: number;
};
export type GitChangedPayload = {
  head: string | null;
  dirty: boolean;
  ahead: number;
  behind: number;
  changedFileCount: number;
  reason: "commit" | "checkout" | "stage" | "worktree" | "fetch" | "unknown";
  revision: number;
  leaseEpoch: number;
};
export type TerminalPtyStartedPayload = {
  ptyId: string;
  cols: number;
  rows: number;
  shell: string;
  cwd: string;
};
export type TerminalPtyOutputDeltaPayload = {
  ptyId: string;
  stream: "stdout" | "stderr";
  chunk: string;
  seq: number;
};
export type TerminalPtyExitedPayload = {
  ptyId: string;
  exitCode: number | null;
  reason: "exit" | "killed" | "owner_gone" | "timeout" | "lost";
};

// A2 FileSystem request/response.
export type FsNodeType = "file" | "dir" | "symlink" | "other";
export type FsTreeNode = {
  name: string;
  path: string;
  type: FsNodeType;
  sizeBytes: number | null;
  mtimeMs: number | null;
  mode: number | null;
  children?: FsTreeNode[] | undefined;
  truncated: boolean;
};
export type FsEncoding = "utf8" | "base64";
export type FileSystemRouteIdentity = {
  epoch: number;
  root: string;
};
export type FsListRequest = {
  path?: string;
  depth?: number;
  maxEntries?: number;
  includeHidden?: boolean;
  route?: FileSystemRouteIdentity;
};
export type FsListResponse = {
  root: FsTreeNode;
  revision: number;
  truncated: boolean;
};
export type FsListBatchRequest = { requests: FsListRequest[] };
export type FsListBatchResponse = { results: FsListResponse[] };
export type FsReadRequest = {
  path: string;
  /** Confine this read to the session's working directory, refusing symlinks. */
  workspaceOnly?: boolean;
  encoding?: FsEncoding;
  maxBytes?: number;
  route?: FileSystemRouteIdentity;
};
export type FsReadResponse = {
  path: string;
  encoding: FsEncoding;
  content: string;
  sizeBytes: number;
  truncated: boolean;
  isBinary: boolean;
  revision: number;
};
/** The largest object any supported storage backend stores. */
export const SANDBOX_FILE_ARTIFACT_MAX_BYTES = 4000 * 1024 ** 2 * 50_000;
export type PublishSandboxFileArtifactRequest = {
  path: string;
  /** Who can open the file. Omitted: the chat's own audience. */
  visibility?: "private" | "workspace";
};
export type SandboxFileArtifactReceipt = {
  type: "sandbox_file";
  sandboxPath: string;
  filename: string;
  artifact: RetainedArtifactReference;
  /** Who can open the file; absent from receipts made before files had audiences. */
  access?: FileAccess | undefined;
};
/** A large sandbox file still being read where it lives (`reading`: hashed
 * before its upload starts) or uploading from there (`uploading`), as HTTP
 * 202 to a publish with respondAsync=true. Publishing the same path again
 * while it runs joins the same read or upload. */
export type SandboxFileArtifactUploadProgress = {
  type: "sandbox_file_upload";
  state: "reading" | "uploading";
  sandboxPath: string;
  filename: string;
  sizeBytes: number;
  transferredBytes: number;
  retryAfterMs: number;
};
export type FsWriteRequest = {
  path: string;
  encoding?: FsEncoding;
  content: string;
  overwrite?: boolean;
  createParents?: boolean;
  route?: FileSystemRouteIdentity;
};
export type FsWriteResponse = {
  path: string;
  sizeBytes: number;
  revision: number;
};
export type FsDeleteRequest = {
  path: string;
  recursive?: boolean;
  route?: FileSystemRouteIdentity;
};
export type FsDeleteResponse = { revision: number };
export type FsMoveRequest = {
  path: string;
  newPath: string;
  overwrite?: boolean;
  createParents?: boolean;
  route?: FileSystemRouteIdentity;
};
export type FsMoveResponse = {
  path: string;
  newPath: string;
  revision: number;
};
export type FsMkdirRequest = {
  path: string;
  recursive?: boolean;
  route?: FileSystemRouteIdentity;
};
export type FsMkdirResponse = { path: string; revision: number };

// A2 Git request/response (the Pierre-diff feed).
export type GitFileStatusCode =
  | "added"
  | "modified"
  | "deleted"
  | "renamed"
  | "copied"
  | "untracked"
  | "ignored"
  | "conflicted"
  | "typechange";
export type GitFileStatus = {
  path: string;
  oldPath: string | null;
  index: GitFileStatusCode | null;
  worktree: GitFileStatusCode | null;
  isConflicted: boolean;
};
export type GitStatusRequest = { path?: string };
export type GitStatusResponse = {
  isRepo: boolean;
  head: string | null;
  /** Exact commit object identity. null for unborn/non-repositories; absent on
   *  legacy adapters. */
  headOid?: string | null | undefined;
  detached: boolean;
  upstream: string | null;
  ahead: number;
  behind: number;
  files: GitFileStatus[];
  revision: number;
};
export type GitDiffLineType = "context" | "add" | "del" | "meta";
export type GitDiffLine = {
  type: GitDiffLineType;
  oldNo: number | null;
  newNo: number | null;
  text: string;
};
export type GitDiffHunk = {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  header: string;
  lines: GitDiffLine[];
};
export type GitFileDiff = {
  path: string;
  oldPath: string | null;
  status: GitFileStatusCode;
  isBinary: boolean;
  isImage: boolean;
  additions: number;
  deletions: number;
  hunks: GitDiffHunk[];
  truncated: boolean;
};
export type GitDiffRequest = {
  path?: string;
  staged?: boolean;
  includeUntracked?: boolean;
  fromRef?: string;
  toRef?: string;
  /** Compare against the merge base of fromRef and toRef (or HEAD and the working tree). */
  mergeBase?: boolean;
  pathspec?: string[];
  contextLines?: number;
  maxBytesPerFile?: number;
};
export type GitDiffResponse = { files: GitFileDiff[]; revision: number };
export type GitReadBatchItemRequest = {
  status: GitStatusRequest;
  diff?: GitDiffRequest;
};
export type GitReadBatchRequest = { requests: GitReadBatchItemRequest[] };
export type GitReadBatchItemResponse = {
  status: GitStatusResponse;
  diff?: GitDiffResponse;
};
export type GitReadBatchResponse = { results: GitReadBatchItemResponse[] };
export type GitLogRequest = {
  path?: string;
  ref?: string;
  maxCount?: number;
  skip?: number;
  pathspec?: string[];
};
export type GitCommit = {
  sha: string;
  shortSha: string;
  parents: string[];
  author: { name: string; email: string; timestamp: number };
  committer: { name: string; email: string; timestamp: number };
  subject: string;
  body: string;
  refs: string[];
};
export type GitLogResponse = { commits: GitCommit[]; hasMore: boolean };
export type GitShowRequest = {
  path?: string;
  ref: string;
  filePath?: string;
  encoding?: FsEncoding;
  maxBytesPerFile?: number;
};
export type GitShowResponse = {
  commit: GitCommit | null;
  files: GitFileDiff[];
  blob: {
    content: string;
    encoding: FsEncoding;
    sizeBytes: number;
    truncated: boolean;
  } | null;
  revision: number;
};

// Workbench v2 turn-end capture (mirror of `@opengeni/contracts` WorkspaceCapture*
// + the M2 read-API response shapes). Reuses FsTreeNode /
// GitFileStatus / GitFileDiff / GitFileStatusCode / FsEncoding above.
export type WorkspaceCaptureFile = {
  path: string;
  status: GitFileStatusCode;
  hash: string | null;
  baseHash: string | null;
  contentRef: string | null;
  sizeBytes: number;
  isBinary: boolean;
  tooLarge: boolean;
  deleted: boolean;
};
export type WorkspaceCaptureRepo = {
  root: string;
  head: string | null;
  /** Exact HEAD commit object identity. null for unborn repositories; absent
   *  on legacy captures. */
  headOid?: string | null | undefined;
  detached: boolean;
  upstream: string | null;
  ahead: number;
  behind: number;
  status: GitFileStatus[];
  diff: GitFileDiff[];
  /** Current branch vs the remote default branch. Absent on legacy captures or
   *  repositories whose remote default ref could not be resolved. */
  branchDiff?: GitFileDiff[] | undefined;
};
export type WorkspaceCaptureDegradedReason =
  | "repository_discovery_command_failed"
  | "repository_discovery_timed_out"
  | "repository_discovery_result_limit_exceeded"
  | "repository_read_unavailable";
export type WorkspaceCaptureStats = {
  repoCount: number;
  fileCount: number;
  additions: number;
  deletions: number;
  totalBytes: number;
  tooLargeCount: number;
  binaryCount: number;
  treeEntryCount: number;
  treeTruncated: boolean;
  durationMs: number;
  fingerprint?: string;
};
export type WorkspaceCaptureManifest = {
  version: 1;
  revision: number;
  capturedAt: string;
  turnId: string | null;
  leaseEpoch: number;
  treeIndex: FsTreeNode;
  treeTruncated: boolean;
  repos: WorkspaceCaptureRepo[];
  files: WorkspaceCaptureFile[];
  stats: WorkspaceCaptureStats;
};
export type WorkspaceRevisionCapturedPayload = {
  revision: number;
  turnId: string | null;
  capturedAt: string;
  leaseEpoch: number;
  stats: WorkspaceCaptureStats;
};
export type WorkspaceRevisionDegradedPayload = {
  revision: number;
  turnId: string | null;
  capturedAt: string;
  leaseEpoch: number;
  reason: WorkspaceCaptureDegradedReason;
};
export type WorkspaceCaptureSignedUrl = { url: string; expiresAt: string };
// GET …/workspace/capture. Exactly one of manifest/manifestUrl is non-null.
export type GetWorkspaceCaptureResponse =
  | {
      available: false;
      degradedReason?: WorkspaceCaptureDegradedReason | null;
      revision?: number | null;
      capturedAt?: string | null;
      turnId?: string | null;
      leaseEpoch?: number | null;
    }
  | {
      available: true;
      revision: number;
      capturedAt: string;
      turnId: string | null;
      leaseEpoch: number;
      sizeBytes: number;
      stats: WorkspaceCaptureStats;
      manifest: WorkspaceCaptureManifest | null;
      manifestUrl: WorkspaceCaptureSignedUrl | null;
    };
// GET …/workspace/capture/file. content inline (≤256KB) OR contentUrl OR marker
// only (tooLarge / missing blob).
export type GetWorkspaceCaptureFileResponse = {
  path: string;
  revision: number;
  status: GitFileStatusCode;
  hash: string | null;
  baseHash: string | null;
  sizeBytes: number;
  isBinary: boolean;
  tooLarge: boolean;
  encoding: FsEncoding | null;
  content: string | null;
  contentUrl: WorkspaceCaptureSignedUrl | null;
};

// A2 Terminal exec + PTY.
export type TerminalExecRequest = {
  command: string;
  cwd?: string;
  timeoutMs?: number;
  emitStream?: boolean;
};
export type TerminalExecResponse = {
  stdout: string;
  stderr: string;
  exitCode: number;
  running: false;
  wallTimeSeconds: number;
};
export type PtyOpenRequest = {
  cols?: number;
  rows?: number;
  cwd?: string;
  shell?: string;
};
export type PtyOpenResponse = {
  ptyId: string;
  streamVia: "sse-events";
  supportsInput: boolean;
};
export type PtyWriteRequest = { ptyId: string; data: string };
export type PtyResizeRequest = { ptyId: string; cols: number; rows: number };
export type PtyCloseRequest = { ptyId: string };

export type SessionStructuredCapabilities = {
  FileSystem: { available: boolean; readOnly: boolean; root: string };
  Terminal: { events: boolean; exec: boolean; pty: { available: boolean } };
  Git: { available: boolean; repos: string[] };
};

export type ScheduledTaskStatus = "active" | "paused";

export type ScheduledTaskRunMode = "new_session_per_run" | "reusable_session" | "existing_session";

/**
 * Whose authority a new schedule runs with: `creator` (the person who saves
 * it owns it, the default) or `workspace` (nobody owns it; its runs use only
 * workspace connections and secrets).
 */
export type ScheduledTaskRunAs = "creator" | "workspace";

export type ScheduledTaskOverlapPolicy = "allow_concurrent" | "skip" | "buffer_one" | "steer";

export type ScheduledTaskDayOfWeek =
  | "SUNDAY"
  | "MONDAY"
  | "TUESDAY"
  | "WEDNESDAY"
  | "THURSDAY"
  | "FRIDAY"
  | "SATURDAY";

export type ScheduledTaskScheduleSpec =
  | { type: "manual" }
  | { type: "once"; runAt: string; timeZone: string }
  | {
      type: "interval";
      everySeconds: number;
      startAt?: string | undefined;
      endAt?: string | undefined;
    }
  | {
      type: "calendar";
      timeZone: string;
      hour: number;
      minute: number;
      daysOfWeek?: ScheduledTaskDayOfWeek[] | undefined;
    };

export type IncidentTelemetrySeriesMetadata = {
  metric: string;
  labels: string[];
};

export type IncidentTelemetryDataRoute =
  | { kind: "mcp"; serverId: string }
  | { kind: "first_party"; tool: FirstPartyMcpToolName }
  | { kind: "vault"; vaultName: string; secretNames: string[] }
  | { kind: "rig_credential_hook"; credentialHookId: string };

export type IncidentTelemetryPreflight = {
  requiredResources: ResourceRef[];
  requiredMcpServerIds: string[];
  requiredFirstPartyMcpTools: FirstPartyMcpToolName[];
  requiredFirstPartyMcpPermissions: KnownPermission[];
  requiredRig: { name: string; credentialHookIds: string[] } | null;
  requiredVaultNames: string[];
  requiredSecretNames: string[];
  dataSource: {
    kind: "prometheus";
    queryPath: "/api/v1/query" | "/api/v1/query_range";
    workspaceLabel: string;
    alertSelectorLabels: string[];
    route: IncidentTelemetryDataRoute;
    requiredSeries: IncidentTelemetrySeriesMetadata[];
    availableSeries: IncidentTelemetrySeriesMetadata[];
  };
};

export type IncidentTelemetryPreflightInput = Omit<
  IncidentTelemetryPreflight,
  | "requiredResources"
  | "requiredMcpServerIds"
  | "requiredFirstPartyMcpTools"
  | "requiredFirstPartyMcpPermissions"
  | "requiredRig"
  | "requiredVaultNames"
  | "requiredSecretNames"
> & {
  requiredResources?: ResourceRef[] | undefined;
  requiredMcpServerIds?: string[] | undefined;
  requiredFirstPartyMcpTools?: FirstPartyMcpToolName[] | undefined;
  requiredFirstPartyMcpPermissions?: KnownPermission[] | undefined;
  requiredRig?: { name: string; credentialHookIds?: string[] | undefined } | null | undefined;
  requiredVaultNames?: string[] | undefined;
  requiredSecretNames?: string[] | undefined;
};

export type ScheduledTaskAgentConfig = {
  /**
   * The workspace agent each run's chat is with (an agent's "Starts when"):
   * its Instructions, Memory and Can use apply. Only for a task that starts
   * its own chats.
   */
  agentId?: string | undefined;
  /** Agent configuration for every generated session; omitted keeps legacy behavior. */
  agent?: AgentConfigRequest | undefined;
  /**
   * Connector accounts a person pinned for a schedule that starts its own
   * session. Each pinned pair narrows its connector; every other connector
   * uses the owner's current accounts at each run.
   */
  pinnedAccounts?: McpConnectionAccountSelection[] | undefined;
  /** Skip an occurrence instead of running without an unusable pinned account. */
  pinnedAccountsRequired?: true | undefined;
  /** @deprecated Integration Knowledge sync was removed; servers refuse this with 410. It goes in the next SDK major. */
  knowledgeSource?: Extract<ScheduledTaskAction, { kind: "knowledge_source_sync" }> | undefined;
  bundledSkillIds?: BundledSkillId[] | undefined;
  prompt: string;
  resources: ResourceRef[];
  tools: ToolRef[];
  /**
   * Present when runs follow the workspace's default connectors (minus the
   * excluded ones) plus `tools`; absent when runs get exactly `tools`.
   */
  toolPolicy?: ScheduledTaskToolPolicy | undefined;
  metadata: Record<string, unknown>;
  slackBotConnectionId?: string | undefined;
  /** Slack channel a person chose for this task's bot posts; requires slackBotConnectionId. */
  slackBotChannelId?: string | undefined;
  model?: string | undefined;
  reasoningEffort?: ReasoningEffort | undefined;
  sandboxBackend?: SandboxBackend | undefined;
  /** Follow the workspace machine when creating each new run chat. */
  executionTarget?: "workspace_default" | undefined;
  machineTarget?: { targetSandboxId: string; workingDir?: string | undefined } | undefined;
  goal?: GoalSpec | undefined;
  executionClass?: "incident_telemetry" | undefined;
  incidentTelemetryPreflight?: IncidentTelemetryPreflight | undefined;
  maxNestedAgentDepth?: number | undefined;
  /** Seconds a run may wait on a person before the scheduler answers for it. */
  approvalTimeoutSeconds?: number | undefined;
  /** Whether the chats this task starts run unattended; see the request type. */
  unattended?: boolean | undefined;
  /** Remote MCP servers attached to each chat the task starts. */
  mcpServers?: ScheduledTaskMcpServer[] | undefined;
  /** Memory, agent reach and inline Skills of each chat the task starts. */
  memoryScope?: SessionMemoryScope | undefined;
  agentAccess?: SessionAgentAccess | undefined;
  skills?: ScheduledTaskSkill[] | undefined;
};

/** A session-create MCP server without static headers, for chats a task starts. */
export type ScheduledTaskMcpServer = Omit<SessionMcpServerInput, "headers">;

export type ScopedKnowledgeScope =
  | { kind: "organization"; workspaceId: null; subjectId: null }
  | { kind: "workspace"; workspaceId: string; subjectId: null }
  | { kind: "personal"; workspaceId: string | null; subjectId: string };

/** @deprecated Integration Knowledge sync was removed; current servers never return it. It goes in the next SDK major. */
export type KnowledgeSourceSyncLimits = {
  maxItems: number;
  maxBytes: number;
  maxFileBytes: number;
  maxProviderRequests: number;
  maxElapsedSeconds: number;
  maxConcurrency: number;
  maxFailureDetails: number;
};

export type ScheduledTaskAction =
  | { kind: "agent_turn" }
  | {
      kind: "knowledge_source_sync";
      sourceId: string;
      sourceGeneration: number;
      sourceLifecycleGeneration: number;
      sourceConfigGeneration: number;
      controlWorkspaceId: string;
      providerCoordinationKey: string;
      connection: {
        connectionId: string;
        connectionVersion: number;
        providerDomain: string;
        kind: ConnectionKind;
        ownerSubjectId: string;
      };
      destination: ScopedKnowledgeScope;
      initiatingSubjectId: string;
      allDescendants: boolean;
      limits: KnowledgeSourceSyncLimits;
    }
  | {
      /** An App data sync (see the App sync methods); no model runs. */
      kind: "app_sync";
      siteId: string;
      /** The collection it fills; for an SQL table (`target`), the table's name. */
      collection: string;
      mode: "shared" | "personal";
      ownerSubjectId: string;
      tool: { serverId: string; toolName: string };
      declaredTools: Array<{ serverId: string; toolName: string }>;
      connectorTool?: { serverId: string; toolName: string } | null | undefined;
      arguments: Record<string, unknown>;
      recordsPath: string | null;
      key: string;
      fields: string[] | null;
      target?: AppSyncTableTarget | null | undefined;
      paging?: AppSyncPaging | null | undefined;
      maxRecords?: number | null | undefined;
      removeMissing?: boolean | undefined;
      /** The account (route server id) the owner chose for a shared sync. */
      ownerAccount?: string | null | undefined;
    };

export type ScheduledTask = {
  id: string;
  accountId: string;
  workspaceId: string;
  name: string;
  /** Immutable execution owner; null for workspace/service tasks. */
  ownerSubjectId: string | null;
  /**
   * Who can see this schedule. `workspace`: everyone in the workspace.
   * `private`: only its owner; its runs create Only me chats owned by them.
   */
  visibility: SessionVisibility;
  status: ScheduledTaskStatus;
  schedule: ScheduledTaskScheduleSpec;
  temporalScheduleId: string;
  runMode: ScheduledTaskRunMode;
  overlapPolicy: ScheduledTaskOverlapPolicy;
  action: ScheduledTaskAction;
  agentConfig: ScheduledTaskAgentConfig;
  createdBy?: TurnInitiator | undefined;
  createdByContext?: TurnInitiatorContext | undefined;
  authorityRevision: number;
  executionDigest: string;
  targetSessionId: string | null;
  reusableSessionId: string | null;
  // The rig each run binds to (M3); active version resolved per fire. Null ⇒ rig-less.
  rigId: string | null;
  /** Vaults every run may resolve secret references from (the task vault is always included). */
  vaultPolicy?: VaultPolicy | undefined;
  metadata: Record<string, unknown>;
  /**
   * Present and true when the task was created locked: only its creator (the
   * same key or signed service identity) can change, run, resume or delete
   * it, never an agent. A workspace admin can still pause it.
   */
  creatorLocked?: true | undefined;
  createdAt: string;
  updatedAt: string;
  /** Read-only: what `refreshScheduledTaskAccess` would change, for a viewer who can act on it. */
  policyDrift?: ScheduledTaskPolicyDrift | null | undefined;
  /** Read-only: which accounts a run would use if it started now, for a viewer who can act on it. */
  accountPlan?: ScheduledTaskAccountPlan | undefined;
  /** Read-only: why it paused itself, or why its owner was told its runs keep failing. */
  blocker?: ScheduledTaskBlocker | undefined;
  /**
   * Read-only: its recent run history. On get, update, pause and resume; on
   * the list with `include: ["runSummary"]`. Null when it could not be read;
   * absent when not asked for, and from older servers.
   */
  runSummary?: ScheduledTaskRunSummary | null | undefined;
  /** Read-only: its event triggers and event run policy; absent without event triggers. */
  events?: ScheduledTaskEvents | undefined;
};

/** A run as an automation's run summary names it. */
export type ScheduledTaskRunSummaryRun = {
  id: string;
  status: ScheduledTaskRunStatus;
  triggerType: ScheduledTaskTriggerType;
  firedAt: string;
  completedAt: string | null;
  /** The run's stable reason code when it failed or was skipped. */
  error: string | null;
};

/**
 * An automation's recent run history: counts over its newest finished runs
 * (at most 20; success rate is `succeeded / (succeeded + failed)`), its newest
 * run of any status, and its newest failed run among its recent runs.
 */
export type ScheduledTaskRunSummary = {
  recent: { total: number; succeeded: number; failed: number; skipped: number };
  lastRun: ScheduledTaskRunSummaryRun | null;
  lastFailure: ScheduledTaskRunSummaryRun | null;
};

/**
 * What blocks a schedule. `paused`: no later run could start until a person
 * acts, so it paused itself; resume it once the cause is fixed. `notified`:
 * its scheduled runs kept failing or being skipped and its owner was told
 * once; it keeps running. `message` says what would unblock it.
 */
export type ScheduledTaskBlocker = {
  state: "paused" | "notified";
  /** Stable machine reason, such as `scheduled_session_paused`; tolerate new ones. */
  reason: string;
  message: string;
  /** The run that showed the blocker (the first of a failing streak). */
  runId: string;
  since: string;
};

/**
 * What an admin sees of someone else's Only me schedule: that it exists, whose
 * it is, how often it runs and what it costs. Never its name, prompt, settings
 * or runs.
 */
export type PrivateScheduledTaskSummary = {
  id: string;
  ownerSubjectId: string;
  /** The owner's display name or email, when known. */
  ownerName: string | null;
  status: ScheduledTaskStatus;
  schedule: ScheduledTaskScheduleSpec;
  lastRunAt: string | null;
  /** Usage of this schedule's runs over the last 30 days. */
  last30Days: { runs: number; creditUsd: number; estimatedProviderUsd: number };
  createdAt: string;
};

/** One connector named in a scheduled task's access report. */
export type ScheduledTaskAccessConnector = {
  id: string;
  name: string;
};

/**
 * A schedule that follows the workspace's default connectors at each run,
 * the way a new chat does. Connectors a person turned off stay off.
 */
export type ScheduledTaskToolPolicy = {
  mode: "workspace_default";
  excludedMcpServerIds: string[];
};

/**
 * What a scheduled task's saved connectors and Opengeni tools lack compared
 * with what its owner would get by saving it again now, plus pinned accounts
 * that can no longer be used.
 */
export type ScheduledTaskPolicyDrift = {
  /** Workspace default connectors that new schedules get and this one lacks. */
  missingConnectors: ScheduledTaskAccessConnector[];
  /** Connectors this schedule names that this workspace no longer sets up; refresh drops them. */
  unavailableConnectors: ScheduledTaskAccessConnector[];
  /** Default Opengeni tools missing from an agent-created task's frozen tools. */
  missingOpenGeniTools: FirstPartyMcpToolName[];
  /** Connectors whose pinned account can no longer be used; runs continue without them. */
  unavailableAccounts: ScheduledTaskAccessConnector[];
  /** Whether this viewer may run the refresh (a signed-in person, not a key or agent). */
  canRefresh: boolean;
};

/** One connector account a scheduled run would act as. */
export type ScheduledTaskAccountPlanAccount = {
  connectionId: string;
  label: string;
  /** `personal`: the schedule owner's own account. `shared`: a workspace account. */
  scope: "personal" | "shared";
};

export type ScheduledTaskAccountPlanConnector = {
  id: string;
  name: string;
  /** The domain it reaches, such as `contoso.crm4.dynamics.com`; never a URL. Absent from older servers. */
  address?: string | undefined;
  /**
   * Whether a run starting now could use it: `ready`, `signed_out` (an account
   * a run would use stopped working; see `signedOutAccounts`),
   * `pin_unavailable` (a pinned account is gone) or `not_connected`. Tolerate
   * new values. Absent from older servers.
   */
  state?: "ready" | "signed_out" | "pin_unavailable" | "not_connected" | (string & {}) | undefined;
  /** `default`: the owner's current accounts at each run. `pinned`: only the accounts a person chose. */
  mode: "default" | "pinned";
  /** Accounts a run would use if it started now; empty when none can be used. */
  accounts: ScheduledTaskAccountPlanAccount[];
  /** Pinned accounts that can no longer be used; always empty in `default` mode. */
  unavailablePins: Array<{ connectionId: string }>;
  /** Accounts a run would use but whose sign-in stopped working. Absent from older servers. */
  signedOutAccounts?: ScheduledTaskAccountPlanSignedOutAccount[] | undefined;
};

/** An account a run would use whose sign-in stopped working; signing in again fixes it. */
export type ScheduledTaskAccountPlanSignedOutAccount = {
  connectionId: string;
  label: string;
  scope: "personal" | "shared";
  /** `needs_reauth`: someone must sign in again. Readers tolerate new values. */
  status: "needs_reauth" | (string & {});
};

/**
 * Which connector accounts a run of this schedule would use if it started
 * now, resolved at read time from the owner's live connections. Nothing here
 * is stored.
 */
export type ScheduledTaskAccountPlan = {
  connectors: ScheduledTaskAccountPlanConnector[];
};

/** Re-freeze with the caller's current authority; `executionDigest` is the reviewed head. */
export type RefreshScheduledTaskAccessRequest = {
  executionDigest: string;
  /** Default connectors and Opengeni tools to keep off; only narrows what the refresh adds. */
  leaveOut?:
    | {
        connectors?: string[] | undefined;
        openGeniTools?: FirstPartyMcpToolName[] | undefined;
      }
    | undefined;
};

export type CreateSessionRequest = {
  /** Omitted: defaults/inheritance; []: no bundled guidance. Children cannot widen. */
  bundledSkillIds?: BundledSkillId[] | undefined;
  excludedMcpServerIds?: string[] | undefined;
  // Optional UUID preallocated by an embedding host so it can durably link its
  // projection before Opengeni admits the initial turn. Replays must retain the
  // same UUID and idempotency key.
  requestedSessionId?: string | undefined;
  /**
   * Optional usage limit for a new root task in USD micros of API-equivalent
   * model usage (null/omitted: no limit; 0: stop before the first model
   * request). Person or trusted host only. `OpenGeniClient.createSession`
   * sends a limited create with `startMode: "standard"`, which servers that
   * predate usage limits reject before creating or starting anything; it then
   * throws `OpenGeniSessionUsageLimitUnsupportedError`, as it does for a
   * response that does not echo the requested limit.
   */
  usageLimitMicros?: number | null | undefined;
  visibility?: SessionVisibility | undefined;
  initialMessage?: string | undefined;
  /** Exempt the new session from the idle-session archive, e.g. for a persistent agent. */
  keepLive?: boolean | undefined;
  /**
   * No person will see or answer questions until the task ends (an API
   * automation or other headless run). The agent is told so and resolves open
   * choices itself instead of asking; tools that wait for a person are not
   * offered, and a call that needs someone's approval is refused instead of
   * waiting. A person's later message does not change it; turn it off with
   * `updateSessionUnattended`. Not inherited by child sessions, and a fork
   * reads as attended. Servers that predate it ignore it.
   */
  unattended?: boolean | undefined;
  /**
   * Start the chat with an agent the caller can use: it follows the agent's
   * current Instructions. Its First message is not sent; the app puts it in
   * the composer instead.
   */
  agentId?: string | undefined;
  /**
   * The new chat's name, description and avatar, as if a person set them (a
   * bot started from a template, for example). Display metadata only; never
   * sent to the model.
   */
  profile?:
    | {
        title?: string | undefined;
        description?: string | undefined;
        avatar?: SessionAvatar | undefined;
      }
    | undefined;
  /**
   * `realtime` creates an idle session shell so realtime voice can be the
   * first interaction. `standard` is the explicit default; `createSession`
   * sends it with a usage limit so servers that predate limits reject the
   * create instead of starting uncapped work.
   */
  startMode?: "realtime" | "standard" | undefined;
  /** Model-visible application context attached to the initial user message; omitted by standard timeline rendering. */
  modelContext?: string | undefined;
  /**
   * Tools `modelContext` is for, such as the tool that reaches the open
   * document it names, or the tools an application's MCP server publishes for
   * the record it names (by their published names). The first turn loads them
   * before its first model request, as a tool search by name would, so it can
   * use them without searching; the session's tools are unchanged. Decided
   * once at creation; names outside the session's tool selection are ignored.
   */
  modelContextTools?: string[] | undefined;
  /**
   * IANA time zone of the person sending `initialMessage` (for example
   * `Europe/Oslo`), so the model sees the message's local time. In a browser
   * or app the client fills in the device's zone when this is omitted;
   * invalid names are dropped.
   */
  timeZone?: string | undefined;
  // Per-session agent persona/system instructions (org-visible metadata, not a
  // secret). Delivered system-level, composed AFTER the per-workspace persona —
  // how a host supplies per-agent-type prompts without leaking them into the
  // user-visible timeline. Trimmed, non-empty, max 65536 chars.
  instructions?: string | undefined;
  /** Immutable normalized prompt-policy role; distinct from membership roles. */
  policyRole?: string | undefined;
  resources?: ResourceRef[] | undefined;
  /** Inline skills fixed onto this session; omitted children inherit them. */
  skills?: SessionSkillInput[] | undefined;
  /** Installed session-selected Skill identities to freeze onto this session at creation. */
  installedSkillIds?: string[] | undefined;
  /**
   * MCP servers to select. Omitted follows the workspace defaults; an explicit
   * array (including `[]`) is an exact allow-list over workspace/deployment
   * servers. Servers attached in this request's `mcpServers` are always
   * selected; list one here only to set `eager`/`optional`.
   */
  tools?: ToolRef[] | undefined;
  metadata?: Record<string, unknown> | undefined;
  model?: string | undefined;
  reasoningEffort?: ReasoningEffort | undefined;
  latencyMode?: LatencyMode | undefined;
  sandboxBackend?: SandboxBackend | undefined;
  // The enrolled machine (a sandbox id) to run this session on; seeds the
  // active-sandbox pointer at creation so the first turn lands on it.
  targetSandboxId?: string | undefined;
  // Host working directory for a connected-machine target (the agent runs here;
  // default = the machine's launch dir). Ignored for managed sandboxes.
  workingDir?: string | undefined;
  // The rig to bind this session to (M3). Its active version is frozen onto the
  // session at create. Omitted ⇒ the workspace default rig when set, else rig-less.
  rigId?: string | undefined;
  /**
   * The session goal. When omitted on a top-level `unattended: true` create
   * with an `initialMessage`, Opengeni sets a goal that stands for that
   * message, so the run keeps going until the agent completes or pauses it.
   * `null` creates the session without a goal.
   */
  goal?: GoalSpec | null | undefined;
  clientEventId?: string | undefined;
  // Workspace-scoped CREATE idempotency key: forward a STABLE value to make a
  // double-submit/retry of the same logical create collapse to one session.
  // Distinct from the per-call clientEventId.
  idempotencyKey?: string | undefined;
  // The caller's new-chat draft revision this create was composed from. The
  // create is never refused over it: once the session is accepted, the server
  // clears that draft only while it is still at this revision or holds exactly
  // what was sent, so a newer draft saved on another device stays.
  expectedNewSessionDraftRevision?: number | undefined;
  agentLearning?: import("@opengeni/contracts").AgentLearningOverrides | undefined;
  maxNestedAgentDepth?: number | undefined;
  firstPartyMcpPermissions?: string[] | undefined;
  firstPartyMcpTools?: FirstPartyMcpToolName[] | undefined;
  /**
   * One agent configuration: capabilities, identity, instructions alias and
   * renderer. Omission keeps today's behavior (a child inherits its parent's).
   * Children may only narrow. Requires the server's admission switch.
   *
   * Or an organization agent (Console agents): its key or id, or
   * `{ ref, ...changes }`, where the other fields change settings for this
   * chat only and `instructions` are added after the agent's. `agentId` keeps
   * naming workspace agents only.
   */
  agent?: AgentConfigRequest | OrgAgentRef | OrgAgentSessionRequest | undefined;
  /**
   * `reject`: refuse the create (422 `agent_override_rejected`) when it would
   * change the organization agent's settings. Default `allow`.
   */
  agentOverrides?: OrgAgentOverridesMode | undefined;
  mcpServers?: SessionMcpServerInput[] | undefined;
  mcpApprovalPolicies?: Record<string, SessionMcpApprovalPolicy> | undefined;
  connectionAccounts?: McpConnectionAccountSelection[] | undefined;
  /** Atomically attach the server-derived personal rig closure to the initial turn. */
  personalResourceAttachment?: PersonalResourceAttachmentIntent | undefined;
  // Shared-sandbox placement (mirror of `@opengeni/contracts` CreateSessionRequest.sandbox,
  // addendum 05 §D.1). Three-way union; OMITTED ⇒ the context-dependent server default
  // (from inside a session → "shared" with the creator's box, top-level → "new").
  //   - "shared":  join the CREATOR's box (requires a parent session; top-level → 422).
  //   - "new":     mint a fresh singleton box (group ≡ the new session's id).
  //   - {groupId}: join a SPECIFIC sibling group in THIS workspace (manager fan-out).
  sandbox?: "shared" | "new" | { groupId: string } | undefined;
  // --- Agent access scope, end-user label, memory scope ---------------------
  // Mirror of the contracts additions that land with the session agent-access
  // release. Which other sessions the agent may reach; defaults to "workspace"
  // on the platform (the chat facade defaults to "session").
  agentAccess?: SessionAgentAccess | undefined;
  /** Opaque end-user label inside the workspace. Not a subject, not authority. */
  /** Select identity with server-side asUser(), not session creation data. */
  scopeSubjectId?: never;
  /** Which Memory the agent reads and where it saves; "user" requires `scopeSubjectId`. */
  memoryScope?: SessionMemoryScope | undefined;
};

export type SessionAgentAccess = "session" | "user" | "workspace";
export type SessionScopeSubjectId = string;
export type SessionMemoryScope = "workspace" | "user" | "off";

// --- Access, workspaces, API keys -------------------------------------------

export const KNOWN_PERMISSIONS = [
  "account:read",
  "account:admin",
  "members:manage",
  "workspace:create",
  "billing:read",
  "billing:manage",
  "workspace:read",
  "workspace:admin",
  "sessions:create",
  "sessions:read",
  "sessions:control",
  // sandbox workspace (mirror of @opengeni/contracts Permission). stream:view is
  // strictly broader than sessions:read (un-redacted pixels); stream:control is
  // the never-granted-v1 raw-input plane; stream:acknowledge is the secret-leak
  // consent gate.
  "stream:view",
  "stream:control",
  "stream:acknowledge",
  "files:upload",
  "files:read",
  "files:write",
  "terminal:attach",
  "documents:manage",
  "documents:search",
  "scheduled_tasks:manage",
  "scheduled_tasks:run",
  "github:manage",
  "github:use",
  "api_keys:manage",
  "usage_allowances:manage",
  "connections:read",
  "connections:write",
  "connections:personal",
  "capabilities:manage",
  "environments:manage",
  "environments:use",
  "variable-sets:list",
  "variable-sets:read",
  "variable-sets:write",
  "variable-sets:manage",
  "variable-sets:attach",
  "variable-sets:use",
  "secrets:list",
  "secrets:read",
  "secrets:write",
  "secrets:use",
  "mcp_servers:attach",
  "codemode:call",
  "goals:manage",
  "enrollments:read",
  "enrollments:manage",
  "rigs:use",
  "rigs:manage",
  "artifacts:read",
  "artifacts:publish",
  "agents:read",
  "agents:manage",
  "tool_credentials:write",
] as const;

export type KnownPermission = (typeof KNOWN_PERMISSIONS)[number];

/**
 * Permissions the SDK knows about today, kept open so a newer Opengeni server
 * can introduce permissions without breaking older SDK consumers.
 */
export type Permission = KnownPermission | (string & {});

export type FirstPartyMcpToolName =
  | "knowledge_search"
  | "knowledge_prepare_save"
  | "knowledge_get"
  | "knowledge_browse"
  | "knowledge_save"
  | "knowledge_retain_file"
  | "meetings_search"
  | "meeting_read"
  | "meeting_notes_save"
  | "meeting_update"
  | "knowledge_retain_message"
  | "knowledge_archive"
  | "instruction_policy_save"
  | "instruction_policy_get"
  | "set_session_title"
  | "set_waiting_on"
  | "session_links_add"
  | "session_links_remove"
  | "notify_user"
  | "notification_withdraw"
  | "inbox_tidy"
  | "call_user"
  | "goal_set"
  | "goal_update"
  | "goal_progress"
  | "wait_for_input"
  | "goal_complete"
  | "goal_pause"
  | "goal_resume"
  | "memory_search"
  | "memory_save"
  | "memory_correct"
  | "preference_registry_summary"
  | "preference_registry_get"
  | "task_notes_list"
  | "task_note_save"
  | "task_note_archive"
  | "task_note_replace"
  | "work_claim_upsert"
  | "work_claim_release"
  | "knowledge_propose"
  | "knowledge_correct"
  | "task_note_promote_knowledge"
  | "task_note_promote_instruction_policy"
  | "task_note_promote_preference"
  | "instruction_policy_propose"
  | "preference_propose"
  | "remember"
  | "remember_confirm"
  | "company_profile_propose"
  | "company_profile_confirm"
  | "sandboxes_list"
  | "sandbox_attach"
  | "sandbox_swap"
  | "run_on"
  | "sandbox_provision"
  | "connected_machine_remove"
  | "connected_machine_enroll_token"
  | "connected_machine_enable_screen_control"
  | "project_list"
  | "project_get"
  | "project_create"
  | "project_update"
  | "project_reorder"
  | "project_delete"
  | "session_set_project"
  | "sidebar_layout_get"
  | "sidebar_layout_update"
  | "admin_actions_search"
  | "admin_action_describe"
  | "admin_action_call"
  | "rig_list"
  | "rig_get"
  | "rig_propose_change"
  | "rig_verify"
  | "rig_promote"
  | "sessions_list"
  | "session_get"
  | "session_set_model"
  | "session_events"
  | "session_wait"
  | "command_read"
  | "command_wait"
  | "session_create"
  | "session_queue_message"
  | "session_send_message"
  | "session_message_status"
  | "session_target_get"
  | "session_target_set"
  | "session_pause"
  | "session_resume"
  | "session_steer"
  | "session_human_input_respond"
  | "set_other_session_title"
  | "bot_template_save"
  | "agent_setup_plan_save"
  | "interaction_discover"
  | "browser_open"
  | "browser_tabs"
  | "browser_observe"
  | "browser_act"
  | "browser_read"
  | "browser_screenshot"
  | "browser_clipboard"
  | "browser_debug"
  | "browser_downloads"
  | "browser_download_save"
  | "browser_record"
  | "browser_auth"
  | "interaction_request_human"
  | "browser_identity"
  | "browser_publish"
  | "browser_lifecycle"
  | "computer_open"
  | "computer_targets"
  | "computer_observe"
  | "computer_clipboard"
  | "computer_act"
  | "computer_lifecycle"
  | "excel_run"
  | "secret_search"
  | "secret_save"
  | "secret_get"
  | "secret_move"
  | "secret_delete"
  | "secret_profile_get"
  | "secret_profile_set"
  | "variable_set_list"
  | "environment_list"
  | "variable_set_get_variable"
  | "variable_set_set_variable"
  | "environment_set_variable"
  | "capability_catalog_search"
  | "capability_authorization_request"
  | "custom_mcp_setup_request"
  | "github_connect_link"
  | "github_repositories_list"
  | "github_repository_attach"
  | "social_connections_list"
  | "social_posts_recent"
  | "social_daily_analysis_context"
  | "social_search_live"
  | "social_mentions_live"
  | "social_thread_fetch"
  | "social_posts_sync"
  | "social_post_reply"
  | "x_accounts_list"
  | "x_search_live"
  | "x_mentions_live"
  | "x_thread_fetch"
  | "x_posts_sync"
  | "x_post_reply"
  | "reddit_accounts_list"
  | "reddit_search_live"
  | "reddit_mentions_live"
  | "reddit_thread_fetch"
  | "reddit_posts_sync"
  | "reddit_post_reply"
  | "scheduled_tasks_list"
  | "scheduled_tasks_get"
  | "scheduled_tasks_create"
  | "scheduled_tasks_update"
  | "scheduled_tasks_pause"
  | "scheduled_tasks_resume"
  | "scheduled_tasks_trigger"
  | "scheduled_tasks_delete"
  | "scheduled_task_runs_list"
  | "event_sources_list"
  | "events_get"
  | "event_sources_create_webhook"
  | "event_sources_update"
  | "event_sources_delete"
  | "slack_bot_list_channels"
  | "slack_bot_search"
  | "slack_bot_channel_history"
  | "slack_bot_thread_replies"
  | "slack_bot_list_users"
  | "slack_bot_list_files"
  | "slack_bot_file_info"
  | "slack_bot_file_content"
  | "slack_bot_upload_file"
  | "slack_bot_post_message"
  | "slack_bot_delete_message"
  | "slack_bot_prepare_message"
  | "slack_bot_send_prepared_message"
  | "slack_agent_handoff"
  | "slack_agent_suggest"
  | "slack_agent_chats"
  | "slack_agent_propose"
  | "fiken_companies_list"
  | "fiken_contacts_list"
  | "fiken_contact_create"
  | "fiken_products_list"
  | "fiken_invoices_list"
  | "fiken_invoice_get"
  | "fiken_invoice_draft_create"
  | "fiken_bank_accounts_list"
  | "fiken_purchases_list"
  | "fiken_sales_list"
  | "atlassian_sources_list"
  | "atlassian_search"
  | "atlassian_get"
  | "sandbox_file_publish"
  | "artifacts_list"
  | "artifacts_get_source"
  | "artifacts_prepare_upload"
  | "artifacts_create"
  | "artifacts_publish"
  | "artifacts_rollback"
  | "artifacts_archive"
  | "artifacts_restore"
  | "app_data_describe"
  | "app_data_define_collection"
  | "app_data_set_audience"
  | "app_data_query"
  | "app_data_write"
  | "app_data_import"
  | "app_data_export"
  | "app_data_reset"
  | "app_files_list"
  | "app_files_upload"
  | "app_files_delete"
  | "app_publication_get"
  | "app_publication_update"
  | "app_publication_apply_fix"
  | "app_hostname_check"
  | "app_sql_inspect"
  | "app_sql_enable"
  | "app_sql_migrate"
  | "app_sql_define_query"
  | "app_sql_query"
  | "app_sql_run"
  | "app_sql_execute"
  | "app_sql_export"
  | "app_sql_import"
  | "app_sql_reset"
  | "site_data_describe"
  | "site_data_define_collection"
  | "site_data_query"
  | "site_data_write"
  | "site_data_import"
  | "site_data_export"
  | "site_data_reset"
  | "app_sync_save"
  | "app_sync_list"
  | "app_sync_delete"
  | "app_sync_run"
  | "app_sync_opt_in"
  | "app_webhook_save"
  | "app_webhook_list"
  | "app_webhook_delete"
  | "app_server_runs"
  | "app_server_run"
  | "site_files_list"
  | "site_files_upload"
  | "site_files_delete"
  | "site_publication_get"
  | "site_publication_update"
  | "site_publication_apply_fix"
  | "site_hostname_check"
  | "site_sql_inspect"
  | "site_sql_enable"
  | "site_sql_migrate"
  | "site_sql_define_query"
  | "site_sql_query"
  | "site_sql_run"
  | "site_sql_execute"
  | "site_sql_export"
  | "site_sql_import"
  | "site_sql_reset"
  | "app_export"
  | "app_install"
  | "app_upgrade"
  | "editable_artifact_list"
  | "editable_artifact_create"
  | "editable_artifact_import"
  | "editable_artifact_get"
  | "editable_artifact_inspect"
  | "editable_artifact_apply"
  | "editable_artifact_export"
  | "editable_artifact_export_status";

export type ProductAccessMode = "local" | "configured" | "managed";

export type ModelCapabilitySupportV1 = "supported" | "unsupported" | "unknown";

export type ModelCapabilityStateV1 = {
  upstream: ModelCapabilitySupportV1;
  runnable: boolean;
};

export type ModelCapabilitiesV1 = {
  reasoning: ModelCapabilityStateV1 & {
    efforts: ReasoningEffort[];
    defaultEffort: ReasoningEffort | null;
    required: boolean;
  };
  functionCalling: ModelCapabilityStateV1;
  structuredOutput: ModelCapabilityStateV1;
  hostedTools: {
    webSearch: ModelCapabilityStateV1;
    xSearch: ModelCapabilityStateV1;
    codeExecution: ModelCapabilityStateV1;
  };
  inputModalities: Array<"text" | "image" | "audio">;
  inputFileMediaTypes?: string[] | undefined;
  outputModalities: Array<"text" | "image" | "audio">;
  transports: {
    sse: ModelCapabilityStateV1;
    responsesWebSocket: ModelCapabilityStateV1;
    realtimeAudio: ModelCapabilityStateV1;
  };
  promptCaching?:
    | (ModelCapabilityStateV1 & {
        mode: "implicit" | "automatic" | "none";
      })
    | undefined;
  latencyModes: Array<{
    id: "standard" | "priority" | "fast" | "ultrafast";
    upstream: ModelCapabilitySupportV1;
    runnable: boolean;
    billingMultiplierBps?: number | undefined;
  }>;
};

export type ModelCredentialSourceV1 =
  | { kind: "deployment"; mechanism: "api_key" | "azure_ad_bearer" | "aws_iam" }
  | { kind: "connected_subscription"; provider: "codex" | "xai" | "claude" | "antigravity" }
  | { kind: "workspace_connection"; mechanism: "api_key" }
  | { kind: "organization_connection"; mechanism: "api_key" };

export type ModelBillingAttributionV1 = {
  upstreamPayer: "deployment" | "workspace" | "organization" | "connected_subscription";
  metering: "opengeni_credits" | "external";
};

export type ModelCostClassV1 = "free" | "credits" | "subscription" | "workspace" | "organization";

export type ModelPricingV1 = {
  inputMicrosPerMillionTokens: number;
  cachedInputMicrosPerMillionTokens?: number | undefined;
  cacheWriteMicrosPerMillionTokens?: number | undefined;
  outputMicrosPerMillionTokens: number;
  marginBps?: number | undefined;
};

export type ModelPricingScheduleV1 = {
  default: ModelPricingV1;
  inputTokenTiers?:
    | Array<{
        minimumInputTokens: number;
        pricing: ModelPricingV1;
      }>
    | undefined;
};

/**
 * One model a client may select at send time, plus the provider that serves it.
 * The wire API (`responses` | `chat`) lets a client reason about provider
 * capabilities; the provider id/label drive a picker's grouping. Mirrors the
 * `ClientModel` shape projected into `ClientConfig` by the server.
 */
export type ClientModel = {
  id: string;
  label: string;
  /** Optional curated compact label for dense UI (e.g. mobile composer). */
  shortLabel?: string | undefined;
  /** Optional HTTPS maker logo supplied by the model catalog. */
  logoUrl?: string | undefined;
  /** Provider id (e.g. `openai`, `azure`, or a registry provider id). */
  provider: string;
  providerLabel: string;
  api: "responses" | "chat" | "anthropic-messages";
  source?:
    | "opengeni"
    | "codex"
    | "supergrok"
    | "antigravity"
    | "workspace_gateway"
    | "openrouter"
    | undefined;
  contextWindowTokens?: number | undefined;
  schemaVersion?: 1 | undefined;
  aliases?: string[] | undefined;
  deployment?:
    | {
        upstreamModelId: string;
        wireApi: "responses" | "chat" | "anthropic-messages";
      }
    | undefined;
  executionLimits?:
    | {
        contextWindowTokens: number | null;
        effectiveContextWindowTokens: number | null;
        autoCompactTokenLimit: number | null;
        toolOutputTruncationTokens: number | null;
      }
    | undefined;
  credentialSource?: ModelCredentialSourceV1 | undefined;
  billing?: ModelBillingAttributionV1 | undefined;
  cost?: ModelCostClassV1 | undefined;
  /** Local speed controls for a public choice without a model capability record. */
  choiceSpeeds?: LatencyMode[] | undefined;
  capabilities?: ModelCapabilitiesV1 | undefined;
  pricing?: ModelPricingScheduleV1 | undefined;
  definitionVersion?: string | undefined;
  /**
   * Transient availability hint. `reason: "region_restricted"`: the workspace
   * is EU-only and this model's route is not EU by its residency record.
   */
  availability?: ModelAvailabilityV1 | undefined;
  /** Where this route processes data, and how that is known. Absent means unknown, never EU. */
  residency?: ClientModelResidencyV1 | undefined;
};

export type ModelAvailabilityV1 = {
  status: "available" | "unavailable" | "degraded" | "unknown";
  selectable: boolean;
  reason:
    | "missing_credential"
    | "needs_reauth"
    | "credential_not_ready"
    | "not_entitled"
    | "provider_unhealthy"
    | "policy_blocked"
    | "unsupported"
    | "credits_disabled"
    | "region_restricted"
    | null;
  checkedAt: string | null;
};

export type ModelCredentialReadinessV1 = {
  status: "ready" | "not_ready" | "error";
  reason:
    | "missing_credential"
    | "needs_reauth"
    | "prerequisites_missing"
    | "resolver_error"
    | "observation_stale"
    | null;
  basis: "configuration" | "connection" | "resolver";
  checkedAt: string | null;
};

export type WorkspaceModelCatalogModel = ClientModel & {
  /** Workspace preference, separate from immutable model execution limits. */
  compactionPolicy?:
    | {
        defaultTokens: number;
        /** This workspace's own limit; null follows the organization's or the model's default. */
        overrideTokens: number | null;
        /** The organization's limit this workspace follows while it sets none. */
        organizationTokens?: number | null | undefined;
        effectiveTokens: number;
        minimumTokens: number;
        maximumTokens: number;
      }
    | undefined;
  credentialReadiness: ModelCredentialReadinessV1;
  creditFunding?: "promotional" | "general" | "unavailable" | undefined;
  /**
   * Set on the person's own subscription models while the organization's plan
   * doesn't include them: the plan they need. Absent when the model can run,
   * and from older servers.
   */
  requiredPlan?: OwnSubscriptionPlan | undefined;
  /**
   * Exact verdict of the policy the workspace runs with (its own lists within
   * its organization's, and its credit switch), without exposing provider
   * identity.
   */
  policyAllowed?: boolean | undefined;
  /**
   * False when the organization's allowlist, a ceiling the workspace's own
   * list can't widen, excludes the model. Absent when the organization allows
   * every model, and from older servers. Ignores the credit switch.
   */
  organizationAllowed?: boolean | undefined;
  /**
   * The older models on the same route this model is a newer version of,
   * nearest first, as the catalog declares them. A model list that includes
   * newer models and lists one of them allows this model too. Absent when
   * none, and from older servers.
   */
  newerVersionOf?: string[] | undefined;
  availability: ModelAvailabilityV1;
};

/**
 * The plan an organization needs before its own subscriptions run, from the
 * plan catalog: its key, name and monthly USD price in micros (null when
 * custom-priced).
 */
export type OwnSubscriptionPlan = {
  key: string;
  label: string;
  monthlyPriceMicros: number | null;
};

/** Why a new chat or scheduled task without an explicit model gets its default. */
export type DefaultModelSelectionSource =
  | "workspace"
  | "organization"
  | "subscription"
  | "credits"
  | "deployment";

export type DefaultModelSelection = {
  model: string;
  reasoningEffort: ReasoningEffort;
  source: DefaultModelSelectionSource;
};

export type WorkspaceModelCatalogResponse = {
  models: WorkspaceModelCatalogModel[];
  /** Default for new chats and scheduled tasks that name no model. */
  defaultSelection?: DefaultModelSelection | undefined;
  /**
   * The default this workspace would use once its organization holds an
   * Opengeni credit balance. Null when the deployment does not bill credits.
   */
  creditsSelection?: DefaultModelSelection | null | undefined;
  /**
   * Present while the organization's plan doesn't include its own
   * subscriptions: the plan that does. Absent when they can run, and from
   * older servers.
   */
  ownSubscriptionPlan?: OwnSubscriptionPlan | undefined;
  /**
   * Whether model pickers show only the newest version of each model for the
   * caller: their own choice, else their organization's default. Absent from
   * older servers; treat as false.
   */
  newestModelVersionsOnly?: boolean | undefined;
};

/**
 * The signed-in person's own model picker choice: true or false, or null to
 * follow their organization's default.
 */
export type ModelPickerPreferences = {
  newestModelVersionsOnly: boolean | null;
};

export type UpdateModelPickerPreferencesRequest = ModelPickerPreferences;

/**
 * A custom model's own live model definition: what the runtime uses for the
 * model (limits, reasoning efforts and default, capabilities, Claude wire
 * features, labels), over the deployment's definition and the compiled
 * profile of the same model. Every field is optional; an omitted field keeps
 * the model's own value. The server refuses an inconsistent definition (for
 * example a compaction limit at or above the context window).
 */
export type CustomModelDefinition = {
  label?: string | undefined;
  shortLabel?: string | undefined;
  logoUrl?: string | undefined;
  contextWindowTokens?: number | undefined;
  effectiveContextWindowTokens?: number | undefined;
  autoCompactTokenLimit?: number | undefined;
  toolOutputTruncationTokens?: number | undefined;
  /** Claude models only: the model's own output limit. */
  maxOutputTokens?: number | undefined;
  /** A complete `ModelCapabilitiesV1` declaration that replaces the model's own. */
  capabilities?: Record<string, unknown> | undefined;
  /** The reasoning efforts the model accepts, lowest first (empty: none). */
  reasoningEfforts?: ReasoningEffort[] | undefined;
  defaultReasoningEffort?: ReasoningEffort | null | undefined;
  /** Claude models only: the Claude Messages features the model supports. */
  claude?:
    | {
        prefixBoundThinking?: boolean | undefined;
        progressUpdates?: boolean | undefined;
        conversationSystemMessages?: boolean | undefined;
      }
    | undefined;
};

/** Set (or with null, clear) a custom model's own live definition. */
export type SetCustomModelDefinitionRequest = {
  expectedVersion: number;
  definition: CustomModelDefinition | null;
};

export type WorkspaceGatewayCustomModel = {
  id: string;
  upstreamModelId: string;
  label: string | null;
  /** The model's own live definition; null or omitted when it has none. */
  definition?: CustomModelDefinition | null | undefined;
  version: number;
  createdAt: string;
  updatedAt: string;
};

export type WorkspaceGatewayCustomModelsResponse = {
  models: WorkspaceGatewayCustomModel[];
};

export type CreateWorkspaceGatewayCustomModelRequest = {
  operationId: string;
  upstreamModelId: string;
  label?: string | undefined;
  /** The model's own live definition (see `CustomModelDefinition`). */
  definition?: CustomModelDefinition | undefined;
};

export type DeleteWorkspaceGatewayCustomModelRequest = {
  expectedVersion: number;
  operationId: string;
};

export type WorkspaceOpenRouterCustomModel = WorkspaceGatewayCustomModel;

export type WorkspaceOpenRouterCustomModelsResponse = {
  models: WorkspaceOpenRouterCustomModel[];
};

export type CreateWorkspaceOpenRouterCustomModelRequest = CreateWorkspaceGatewayCustomModelRequest;

export type DeleteWorkspaceOpenRouterCustomModelRequest = DeleteWorkspaceGatewayCustomModelRequest;

export type WorkspaceOpperCustomModel = WorkspaceGatewayCustomModel;

export type WorkspaceOpperCustomModelsResponse = {
  models: WorkspaceOpperCustomModel[];
};

export type CreateWorkspaceOpperCustomModelRequest = CreateWorkspaceGatewayCustomModelRequest;

export type DeleteWorkspaceOpperCustomModelRequest = DeleteWorkspaceGatewayCustomModelRequest;

/** Model connection kinds that carry a per-connection access policy. */
export type ModelConnectionAccessKind =
  | "codex"
  | "supergrok"
  | "vercel_gateway"
  | "openrouter"
  | "anthropic"
  | "claude_subscription"
  | "opper"
  | "openai"
  | "azure_openai"
  | "openai_compatible";

export type OrganizationModelProviderKind =
  | "vercel_gateway"
  | "openrouter"
  | "anthropic"
  | "claude_subscription"
  | "opper"
  /** The organization's ElevenLabs key, for Eleven Realtime voices. */
  | "elevenlabs"
  | "openai"
  | "azure_openai";

/** Organization providers whose key runs models, with custom models to choose. */
export type OrganizationModelCatalogProviderKind = Exclude<
  OrganizationModelProviderKind,
  "elevenlabs"
>;

export type ClaudeUsageWindow = {
  id:
    | "five_hour"
    | "seven_day"
    | "seven_day_opus"
    | "seven_day_sonnet"
    | "seven_day_fable"
    | "seven_day_overage_included"
    | "overage";
  usedPercent: number | null;
  resetsAt: string | null;
  status: "allowed" | "allowed_warning" | "rejected" | null;
  observedAt: string;
  source?: "response_headers" | "provider" | undefined;
};
export type ClaudeUsageRequestStatus = {
  status: ClaudeUsageWindow["status"];
  resetsAt: string | null;
  representativeClaim: ClaudeUsageWindow["id"] | null;
  overageStatus: ClaudeUsageWindow["status"];
  overageResetsAt: string | null;
  upstreamModelId: string | null;
  observedAt: string;
  source?: "response_headers" | "provider" | undefined;
};
export type { SubscriptionUsagePool, SubscriptionUsagePoolsResponse } from "@opengeni/contracts";
import type {
  ClaudeExtraUsage,
  ClaudeLimitResets,
  ClaudeServiceState,
  ClaudeSurfaceUsageWindow,
  ClaudeUsageLimit,
  ClaudeWallReset,
} from "@opengeni/contracts";
export type {
  ClaimClaudeLimitResetRequest,
  ClaimClaudeLimitResetResponse,
  ClaudeExtraUsage,
  ClaudeLimitResetClaim,
  ClaudeLimitResetClaimResult,
  ClaudeLimitResetGrant,
  ClaudeLimitResets,
  ClaudeServiceState,
  ClaudeSurfaceUsageWindow,
  ClaudeUsageLimit,
  ClaudeWallReset,
} from "@opengeni/contracts";

export type ClaudeSubscriptionUsage = {
  connected: boolean;
  credentialVersion: number | null;
  windows: ClaudeUsageWindow[];
  observedAt: string | null;
  source: "response_headers" | "provider" | null;
  refreshStatus: "not_checked" | "available" | "scope_required" | "unavailable" | "reconnect";
  refreshCheckedAt: string | null;
  requestStatus?: ClaudeUsageRequestStatus | null | undefined;
  requestRestrictions?: ClaudeUsageRequestStatus[] | undefined;
  /** Limit reset grants Claude offers the account (absent: not read yet). */
  limitResets?: ClaudeLimitResets | null | undefined;
  /** The at-the-limit reset program, read only while the account is at a limit. */
  wallReset?: ClaudeWallReset | null | undefined;
  /** Claude's limit list, with each scoped limit's share of the weekly limit. */
  limits?: ClaudeUsageLimit[] | undefined;
  /** Paid usage credits. Absent or null: not reported, so unknown (never off). */
  extraUsage?: ClaudeExtraUsage | null | undefined;
  /** Weekly limits of other Claude surfaces, for information only. */
  surfaceWindows?: ClaudeSurfaceUsageWindow[] | undefined;
  /** Service state from the newest model response (fallback, overage, slow tier, grace). */
  serviceState?: ClaudeServiceState | null | undefined;
};

export type OrganizationModelProviderConnection = {
  providerKind: OrganizationModelProviderKind;
  status: "active" | "revoked";
  version: number;
  /** Azure OpenAI only: the non-secret `https://<resource>.openai.azure.com/openai/v1` endpoint. */
  endpoint?: string | undefined;
  /** Azure OpenAI only: how the connection signs in. */
  authMethod?: OrganizationModelProviderAuthMethod | undefined;
  createdAt: string;
  updatedAt: string;
};

/**
 * How an organization connection signs in: an API key, or for Azure OpenAI
 * Microsoft Entra ID as the organization's own app or this deployment's
 * identity (only when the deployment operator offers it).
 */
export type OrganizationModelProviderAuthMethod =
  | "api_key"
  | "entra_client_secret"
  | "entra_deployment_identity";

/** Azure OpenAI only: a Microsoft Entra ID sign-in sent instead of `apiKey`. */
export type OrganizationModelProviderEntraAuthentication =
  | { method: "entra_client_secret"; tenantId: string; clientId: string; clientSecret: string }
  | { method: "entra_deployment_identity" };

export type UpsertOrganizationModelProviderConnectionRequest = {
  operationId: string;
  expectedVersion?: number | undefined;
  /** The provider key. Send it, or `authentication`, not both. */
  apiKey?: string | undefined;
  /** Azure OpenAI only: sign in with Microsoft Entra ID instead of `apiKey`. */
  authentication?: OrganizationModelProviderEntraAuthentication | undefined;
  /** Required for `azure_openai` (its resource endpoint); refused for every other kind. */
  endpoint?: string | undefined;
  claudeIdentity?: { accountUuid: string; deviceId: string } | undefined;
};

export type RevokeOrganizationModelProviderConnectionRequest = {
  operationId: string;
  expectedVersion: number;
};

/**
 * An administrator's own list rate for a connected model, in USD micros
 * (1 USD = 1,000,000) per 1M tokens. Without a cached-input rate, cached
 * input is priced as input.
 */
export type ConnectedModelListPricing = {
  inputMicrosPerMillionTokens: number;
  cachedInputMicrosPerMillionTokens?: number | undefined;
  cacheWriteMicrosPerMillionTokens?: number | undefined;
  outputMicrosPerMillionTokens: number;
};
/**
 * What a connected model's usage costs, for usage estimates, spend limits
 * and Insights (never a charge): the catalogue model whose list rate it
 * shares, such as an Azure deployment's base model, or an explicit rate.
 */
export type ConnectedModelListPrice =
  | {
      basis: "model";
      modelId: string;
      /**
       * Azure OpenAI deployments only: how the deployment is deployed, which
       * sets its price. Global Standard is the catalogue rate; Data Zone
       * Standard costs more; Regional Standard has no verified rate for most
       * models. Absent means Global Standard.
       */
      azureDeployment?: ConnectedModelAzureDeployment | undefined;
    }
  | { basis: "custom"; pricing: ConnectedModelListPricing };
export type ConnectedModelAzureDeployment = "global" | "data_zone_us" | "data_zone_eu" | "regional";
export type OrganizationProviderCustomModel = WorkspaceGatewayCustomModel & {
  /** `chat` or (OpenAI and Azure OpenAI only) `embedding`. */
  kind?: OrganizationCustomModelKind | undefined;
  /**
   * OpenAI, Azure OpenAI and OpenAI-compatible models only (their providers
   * report no cost): the price the model was given, or null.
   */
  listPrice?: ConnectedModelListPrice | null | undefined;
  /**
   * OpenAI, Azure OpenAI and OpenAI-compatible models only: whether its usage
   * gets a cost estimate. False means its calls are recorded as unpriced and
   * spend limits can't count them.
   */
  listPriceKnown?: boolean | undefined;
};
export type OrganizationProviderCustomModelsResponse = {
  models: OrganizationProviderCustomModel[];
  /** OpenAI and Azure OpenAI only: catalogue models with a known list rate to price a model like. */
  priceBasisModelIds?: string[] | undefined;
};
/** Set or clear (null) what an organization model's usage costs. */
export type SetOrganizationCustomModelListPriceRequest = {
  expectedVersion: number;
  listPrice: ConnectedModelListPrice | null;
};
/**
 * Set or clear (null) what a workspace model key's model costs. Its price is
 * not part of the key's version, so no version is expected.
 */
export type SetWorkspaceModelKeyListPriceRequest = {
  listPrice: ConnectedModelListPrice | null;
};
/** Catalogue models with a known list rate that a connected model can be priced like. */
export type ModelPriceBasisModelsResponse = {
  priceBasisModelIds: string[];
};
/**
 * A model the deployment itself configures (its built-in OpenAI or Azure
 * OpenAI route, or a deployment registry provider), with the price the
 * organization gave it. The organization's price is used only while the
 * deployment leaves the model unpriced (`deploymentPriced: false`), for usage
 * estimates, Insights, task limits and allowances; it is never a charge.
 */
export type OrganizationDeploymentModel = {
  /** The product model id, such as an Azure deployment name. */
  id: string;
  label: string;
  upstreamModelId: string;
  /** Served by Azure OpenAI: a base-model price may name a deployment type. */
  azureOpenAI: boolean;
  /** The deployment prices the model itself, so the organization's price is not used. */
  deploymentPriced: boolean;
  /** The organization's price, or null. */
  listPrice: ConnectedModelListPrice | null;
  /** Whether the model's usage gets a cost estimate. */
  listPriceKnown: boolean;
  /** The version a price change names; 0 when the organization never priced it. */
  version: number;
};
export type OrganizationDeploymentModelsResponse = {
  models: OrganizationDeploymentModel[];
  /** Catalogue models with a known list rate that a model can be priced from. */
  priceBasisModelIds: string[];
};
/**
 * Set or clear (null) what the organization's usage of a deployment model
 * costs. `expectedVersion` is the model's `version` as last read (0 before
 * its first price).
 */
export type SetOrganizationDeploymentModelListPriceRequest = {
  expectedVersion: number;
  listPrice: ConnectedModelListPrice | null;
};
/** What an organization custom model serves: chat (agents, chat completions) or embeddings. */
export type OrganizationCustomModelKind = "chat" | "embedding";
export type CreateOrganizationProviderCustomModelRequest =
  CreateWorkspaceGatewayCustomModelRequest & {
    /**
     * Defaults to `chat`. `embedding` (OpenAI and Azure OpenAI only) adds an
     * embeddings model or deployment that serves the embeddings endpoint and
     * is never offered to agents or chat completions.
     */
    kind?: OrganizationCustomModelKind | undefined;
  };
export type DeleteOrganizationProviderCustomModelRequest = DeleteWorkspaceGatewayCustomModelRequest;

/**
 * The reasoning levels a model on an OpenAI-compatible endpoint accepts as
 * `reasoning_effort`, lowest first, and the one it uses by default.
 */
export type CompatibleModelReasoning = {
  efforts: ReasoningEffort[];
  defaultEffort: ReasoningEffort;
};

/**
 * One model of an organization's OpenAI-compatible endpoint. `reasoning` is
 * null when it declares no reasoning levels: chats then offer no reasoning
 * choice and send no `reasoning_effort`.
 */
export type OrganizationCompatibleEndpointModel = OrganizationProviderCustomModel & {
  reasoning: CompatibleModelReasoning | null;
};

/**
 * An organization's own OpenAI-compatible endpoint: an organization model
 * account like its OpenAI key, of which it can connect several. Its key is
 * write-only; its base URL, API format and name are non-secret.
 */
export type OrganizationCompatibleEndpoint = {
  id: string;
  status: "active" | "revoked";
  version: number;
  /** The base URL, usually ending in `/v1`. */
  baseUrl: string;
  /** `chat` for Chat Completions, `responses` for the Responses API. */
  api: "chat" | "responses";
  label: string | null;
  /** Whether requests carry an API key; false for an endpoint that needs none. */
  hasKey: boolean;
  /** The endpoint's active models. */
  models: OrganizationCompatibleEndpointModel[];
  createdAt: string;
  updatedAt: string;
};
export type OrganizationCompatibleEndpointsResponse = {
  endpoints: OrganizationCompatibleEndpoint[];
  /** Catalogue models with a known list rate that a model can be priced like. */
  priceBasisModelIds?: string[] | undefined;
};
/**
 * One API key of an organization's Anthropic API connection, which can hold
 * several. The connection's own key is the first; each session keeps one key
 * while it serves. Never includes the key itself.
 */
export type OrganizationAnthropicApiKey = {
  id: string;
  /** Null for the connection's own key. */
  label: string | null;
  /** Whether this is the connection's own key (replaced or disconnected with the connection). */
  connectionKey: boolean;
  /** The Anthropic organization the key belongs to, when known. */
  anthropicOrganizationId: string | null;
  /** When Anthropic refused the key because its organization is out of credits; null while it serves. */
  creditRefusedAt: string | null;
  createdAt: string;
};
export type OrganizationAnthropicApiKeysResponse = {
  connectionVersion: number;
  keys: OrganizationAnthropicApiKey[];
};
/** Add a further key; the API checks it with Anthropic's free model listing first. */
export type AddOrganizationAnthropicApiKeyRequest = {
  apiKey: string;
  label: string;
};
export type UpdateOrganizationAnthropicApiKeyRequest = {
  label: string;
};
/**
 * Connect an endpoint with its first model; the API checks it with a short
 * test request first. Without `reasoning`, the model's levels are read from
 * the endpoint's model listing when it publishes them; `null` declares none.
 * Omit `apiKey` for an endpoint that needs none (a local Ollama or LM Studio
 * server): its requests then carry no Authorization header.
 */
export type CreateOrganizationCompatibleEndpointRequest = {
  operationId: string;
  baseUrl: string;
  apiKey?: string | undefined;
  model: string;
  api?: "chat" | "responses" | undefined;
  label?: string | undefined;
  reasoning?: CompatibleModelReasoning | null | undefined;
};
/** Replace an endpoint's key, add one, or with an empty `apiKey` stop sending one. */
export type ReplaceOrganizationCompatibleEndpointKeyRequest = {
  operationId: string;
  expectedVersion: number;
  apiKey: string;
};
/** Add a model to an endpoint; `reasoning` works as when connecting the endpoint. */
export type CreateOrganizationCompatibleEndpointModelRequest = {
  operationId: string;
  upstreamModelId: string;
  reasoning?: CompatibleModelReasoning | null | undefined;
};
/**
 * Set one endpoint model's reasoning levels: given levels, `null` for none,
 * or omitted to read them again from the endpoint's model listing.
 */
export type SetOrganizationCompatibleEndpointModelReasoningRequest = {
  expectedVersion: number;
  reasoning?: CompatibleModelReasoning | null | undefined;
};

/**
 * The workspace's hard model/provider allowlist. `null` means unrestricted for
 * that dimension; an empty array is an explicit total block. A model runs only
 * when both this list and `organization` allow it.
 */
export type WorkspaceModelAccessPolicy = {
  allowedProviders: string[] | null;
  allowedModels: string[] | null;
  /**
   * Whether a listed model also allows its newer versions on the same route
   * (`newerVersionOf` on catalog models). Absent from older servers; treat as
   * false.
   */
  includeNewerModels?: boolean | undefined;
  /**
   * Where the policy comes from: the workspace's own, the organization's
   * default it follows, or no restriction. Absent from older servers.
   */
  source?: "workspace" | "organization" | "none" | undefined;
  /**
   * The organization's list: what the workspace uses without its own policy,
   * and a ceiling its own policy can only narrow.
   */
  organization?: {
    allowedProviders: string[] | null;
    allowedModels: string[] | null;
    includeNewerModels?: boolean | undefined;
  } | null;
  /**
   * The workspace's credit switch (its `allowCreditModels` setting). False
   * blocks every model billed in Opengeni credits, including ones added later,
   * whichever allowlist applies. Absent from older servers; treat as true.
   */
  allowCreditModels?: boolean | undefined;
  /**
   * Whether this deployment bills Opengeni credits. When false nothing spends
   * credits, so the switch blocks nothing. Absent from older servers.
   */
  creditBilling?: boolean | undefined;
};

/**
 * Model defaults every workspace in an organization follows until it sets its
 * own (`GET/PATCH /v1/organizations/:id/model-defaults`, owners and admins).
 * The allowlists are the exception: a ceiling every workspace stays within,
 * which a workspace's own allowlist can only narrow.
 */
export type OrganizationModelDefaults = {
  sessionDefaults: { model: string; reasoningEffort: ReasoningEffort } | null;
  allowedProviders: string[] | null;
  allowedModels: string[] | null;
  /**
   * Whether a listed model also allows its newer versions on the same route.
   * Absent from older servers; treat as false.
   */
  includeNewerModels?: boolean | undefined;
  modelCompactionThresholds: Record<string, number>;
  /** Voice settings by realtime model id, for workspaces without their own. */
  realtimeVoice: Record<string, RealtimeVoiceSettings>;
  /**
   * The voice model new voice conversations start with in workspaces without
   * their own choice, until the person picks one; null leaves it automatic.
   */
  realtimeDefaultModel: string | null;
  /**
   * Whether model pickers show only the newest version of each model for
   * people who haven't chosen for themselves. Absent from older servers;
   * treat as false.
   */
  newestModelVersionsOnly?: boolean | undefined;
  updatedAt: string | null;
};

/**
 * Organization instructions: one text every agent in every workspace of the
 * organization follows, composed after the platform CORE and before each
 * workspace's own instructions
 * (`GET/PUT /v1/organizations/:id/instruction-policy`, owners and admins;
 * agents cannot change it). Changes reach turns accepted afterwards.
 */
export type OrganizationInstructionPolicyRevisionSummary = {
  id: string;
  revision: number;
  contentHash: string;
  contentUtf8Bytes: number;
  createdBySubjectId: string;
  reason: string | null;
  createdAt: string;
};

export type OrganizationInstructionPolicyRevision = OrganizationInstructionPolicyRevisionSummary & {
  content: string;
};

export type OrganizationInstructionPolicyActivationEvent = {
  id: string;
  type: "activate" | "rollback";
  revisionId: string;
  revision: number;
  previousRevisionId: string | null;
  activationVersion: number;
  actorSubjectId: string;
  reason: string | null;
  createdAt: string;
};

export type OrganizationInstructionPolicy = {
  /** The active text; empty when none is set or it was cleared. */
  content: string;
  revisionId: string | null;
  /** Pass as `expectedActivationVersion` on the next save or rollback. */
  activationVersion: number;
  activatedAt: string | null;
  activatedBySubjectId: string | null;
  maxContentUtf8Bytes: number;
  /** Newest first (bounded). */
  revisions: OrganizationInstructionPolicyRevisionSummary[];
  /** Newest first (bounded). */
  activationEvents: OrganizationInstructionPolicyActivationEvent[];
  /**
   * False while the deployment does not accept changes yet (saves and
   * rollbacks answer 409 ORGANIZATION_INSTRUCTIONS_NOT_ENABLED).
   */
  changesEnabled?: boolean;
};

/** Save and activate new text; blank text clears the instructions. 409 when stale. */
export type SaveOrganizationInstructionPolicyRequest = {
  content: string;
  expectedActivationVersion: number;
  reason?: string | undefined;
};

/** Make an earlier revision active again. 409 when stale. */
export type RollbackOrganizationInstructionPolicyRequest = {
  revisionId: string;
  expectedActivationVersion: number;
  reason?: string | undefined;
};

/**
 * Field-by-field update; compaction and voice settings merge by model id and
 * null resets one model. `realtimeDefaultModel: null` makes the voice model
 * automatic again.
 */
export type UpdateOrganizationModelDefaultsRequest = {
  sessionDefaults?: { model: string; reasoningEffort: ReasoningEffort } | null | undefined;
  modelPolicy?:
    | {
        allowedProviders?: string[] | null | undefined;
        allowedModels?: string[] | null;
        /** Omitted keeps the saved choice. */
        includeNewerModels?: boolean | undefined;
      }
    | null
    | undefined;
  modelCompactionThresholds?: Record<string, number | null> | undefined;
  realtimeVoice?: Record<string, RealtimeVoiceSettings | null> | undefined;
  realtimeDefaultModel?: SessionRealtimeModel | null | undefined;
  /** The pickers' default for people who haven't chosen for themselves. */
  newestModelVersionsOnly?: boolean | undefined;
};

/** A model-account setting an organization sets, and may lock for every workspace. */
export type ModelAccountSettingKey =
  | "rotation"
  | "providers"
  | "crossProviderFailover"
  | "fallbackOrder"
  | "personalConnectionsAllowed"
  | "personalFallbackAllowed";

/**
 * Where an effective value comes from: the organization, this workspace's
 * override, or the organization with a lock workspaces cannot override.
 */
export type ModelAccountSettingSource = "organization" | "workspace" | "locked";

export type ModelAccountRotationMode = "spread" | "primary_first";

/** Effective model-account settings. */
export type ModelAccountSettingValues = {
  /** How the shared core spreads load across eligible accounts, per provider. */
  rotation: Record<
    string,
    {
      mode: ModelAccountRotationMode;
      primaryConnectionId?: string | null | undefined;
    }
  >;
  providers: Record<
    string,
    {
      /** @deprecated Never set: every account that reaches a workspace serves it. */
      inferenceSource?: "automatic" | "workspace" | "organization" | undefined;
      /** @deprecated Always true: every account that reaches a workspace serves it. */
      useOrganizationAccounts: boolean;
      enabled: boolean;
    }
  >;
  crossProviderFailover: boolean;
  /**
   * Ordered fallback models for a preferred model. A route entry
   * (`"organization-openai/*": ["organization-azure-openai/*"]`) names the
   * organization API-key routes that serve the same model when the route's
   * provider account is exhausted; chats switch back once it works again.
   */
  fallbackOrder: Record<string, string[]>;
  personalConnectionsAllowed: boolean;
  /** Permit a person's opt-in fallback; accepted background work retains its captured authority. */
  personalFallbackAllowed: boolean;
};

/** One source per setting and, for map-valued settings, per entry. */
export type ModelAccountSettingsView = {
  values: ModelAccountSettingValues;
  sources: Record<ModelAccountSettingKey, ModelAccountSettingSource>;
  entrySources: {
    rotation: Record<string, "organization" | "workspace">;
    providers: Record<string, "organization" | "workspace">;
    fallbackOrder: Record<string, "organization" | "workspace">;
  };
};

/** `GET/PATCH /v1/organizations/:id/model-account-settings` (owners and admins). */
export type OrganizationModelAccountSettings = {
  organizationId: string;
  values: ModelAccountSettingValues;
  locked: ModelAccountSettingKey[];
  version: number;
  updatedAt: string | null;
  /**
   * False when this deployment doesn't switch models when subscriptions run
   * out, so `crossProviderFailover` has no effect here. Absent from older servers.
   */
  crossProviderFailoverAvailable?: boolean | undefined;
};

/**
 * Organization change: omitted fields are kept; `fallbackOrder` and `locked`
 * replace the stored value. Locking a setting clears every workspace override of it.
 */
export type UpdateOrganizationModelAccountSettingsRequest = {
  crossProviderFailover?: boolean | undefined;
  fallbackOrder?: Record<string, string[]> | undefined;
  personalConnectionsAllowed?: boolean | undefined;
  personalFallbackAllowed?: boolean | undefined;
  rotation?: Record<string, { mode: ModelAccountRotationMode }> | undefined;
  locked?: ModelAccountSettingKey[] | undefined;
  /** Refuse the write (409) if the settings changed since this version was read. */
  expectedVersion?: number | undefined;
};

/** `GET/PATCH /v1/workspaces/:id/model-account-settings`. */
export type WorkspaceModelAccountSettings = ModelAccountSettingsView & {
  workspaceId: string;
  locked: ModelAccountSettingKey[];
  /** The workspace's stored overrides; null follows the organization. */
  overrides: {
    rotation: Record<string, unknown> | null;
    providers: Record<string, unknown> | null;
    crossProviderFailover: boolean | null;
    fallbackOrder: Record<string, string[]> | null;
    personalConnectionsAllowed: boolean | null;
    personalFallbackAllowed: boolean | null;
  };
  version: number;
  updatedAt: string | null;
  canEdit: boolean;
  /** As on the organization's settings: false when switching models is off here. */
  crossProviderFailoverAvailable?: boolean | undefined;
};

/**
 * Workspace change: `null` follows the organization again; `fallbackOrder`
 * and `rotation` change entry by entry. A locked setting answers 409.
 */
export type UpdateWorkspaceModelAccountSettingsRequest = {
  crossProviderFailover?: boolean | null | undefined;
  personalConnectionsAllowed?: boolean | null | undefined;
  personalFallbackAllowed?: boolean | null | undefined;
  fallbackOrder?: Record<string, string[] | null> | null | undefined;
  rotation?: Record<string, { mode: ModelAccountRotationMode } | null> | null | undefined;
  expectedVersion?: number | undefined;
};

/** Every shared workspace's effective settings and sources, one page. */
export type ModelAccountSettingsOverview = {
  organization: OrganizationModelAccountSettings;
  workspaces: (ModelAccountSettingsView & {
    workspaceId: string;
    name: string;
  })[];
  nextCursor: string | null;
};

/** Why a listed model account cannot be chosen for this session. */
export type ModelAccountChoiceRefusal =
  | "inactive"
  | "personal_not_allowed"
  | "personal_not_owner_work"
  | "session_has_no_owner";

/**
 * Cached usage, not a live check or a promise of available capacity. Source/time
 * describe the snapshot, not each retained window. A past reset does not prove replenishment.
 */
export type ModelAccountUsageSnapshot = {
  /** Snapshot-level time, not the observation time of every retained window. */
  observedAt: string | null;
  source: "usage_endpoint" | "response_headers" | "refusal" | null;
  windows: Array<{
    id: string;
    /** Null means unknown; values over 100 can represent overage. */
    usedPercent: number | null;
    resetsAt: string | null;
    status: "ok" | "warning" | "exhausted" | "unknown";
  }>;
  exhaustedUntil: string | null;
  exhaustedKind: "quota" | "rate_limit" | null;
};

/** An already-visible account, with optional cached usage (never an eligibility decision). */
export type ModelAccountChoiceOption = {
  provider: string;
  connectionId: string;
  label: string | null;
  accountEmail: string | null;
  planType: string | null;
  status: string;
  personal: boolean;
  source: "workspace" | "organization" | "personal";
  allowedModelIds: string[] | null;
  choosable: boolean;
  refusal: ModelAccountChoiceRefusal | null;
  /** Omitted on older servers; null means no decodable stored snapshot. Readings may be partial or stale. */
  usage?: ModelAccountUsageSnapshot | null | undefined;
};

/** A session's current account, what it may switch to, and the effective personal settings. */
export type SessionModelAccountChoiceResponse = {
  /** Last committed placement; neither queued account choices nor unplaced proposals are serving truth. */
  serving?:
    | {
        turnId: string;
        provider: string;
        connectionId: string | null;
        modelId: string;
        preferredModelId: string;
        reasoningEffort: ReasoningEffort;
        latencyMode: LatencyMode;
      }
    | null
    | undefined;
  /** The session's account when it has bindings for one provider only; else null (see `bindings`). */
  binding: {
    provider: string;
    connectionId: string | null;
    choice: "explicit" | "automatic";
  } | null;
  /** One binding per provider. */
  bindings: {
    provider: string;
    connectionId: string | null;
    choice: "explicit" | "automatic";
  }[];
  accounts: ModelAccountChoiceOption[];
  personal: {
    connectionsAllowed: boolean;
    fallbackAllowed: boolean;
    fallbackOptIn: boolean;
  };
};

/**
 * A connection becomes the choice for its provider; other providers' choices
 * stay. `connectionId: null` returns `provider`'s choice to automatic, or
 * every provider's when `provider` is omitted.
 */
export type SetSessionModelAccountChoiceRequest = {
  connectionId: string | null;
  provider?: string;
};

export type SetSessionModelAccountChoiceResponse = {
  changed: boolean;
  appliedTo: "waiting_turn" | "next_turn";
  provider: string | null;
  connectionId: string | null;
  choice: "explicit" | "automatic";
};

/** The caller's own model-account preferences in an organization. */
export type ModelAccountPreferences = {
  personalFallbackOptIn: boolean;
  version: number;
};

export type UpdateModelAccountPreferencesRequest = {
  personalFallbackOptIn: boolean;
  expectedVersion?: number;
};

/**
 * What agents may do in the app for a person, organization-wide.
 * `sessionAdminAccessAllowed`: members may give a session they started their
 * own full access (off by default; turning it off ends every session's full
 * access). `chatActionsAllowed`: in a chat a person started, the agent may do
 * what that person could do in the app's pages and settings, each change only
 * after the person confirms it in the chat (on by default).
 */
export type OrganizationAgentAdminAccess = {
  sessionAdminAccessAllowed: boolean;
  chatActionsAllowed: boolean;
  updatedAt: string | null;
};

/** Change either choice; an omitted one stays as it is. */
export type UpdateOrganizationAgentAdminAccessRequest = {
  sessionAdminAccessAllowed?: boolean;
  chatActionsAllowed?: boolean;
};

/**
 * The organization's EU-only inference setting. When on, every model call for
 * its workspaces runs on an EU route or not at all. Any member can read it;
 * owners and admins can turn it on, and only an owner or admin in the app in a
 * browser can turn it off (`canTurnOff`).
 */
export type OrganizationInferenceResidency = {
  organizationId: string;
  euOnly: boolean;
  /** 0 until the setting is first changed. */
  version: number;
  updatedAt: string | null;
  /** Whether the caller may turn EU-only off: only an owner or admin in a browser. */
  canTurnOff: boolean;
  changed?: boolean | undefined;
};

/**
 * Turn EU-only on or off. `expectedVersion` is the current `version` (a stale
 * one is `409`); `operationId` makes a retry safe. Changes answer `503` while
 * the deployment doesn't allow them yet.
 */
export type UpdateOrganizationInferenceResidencyRequest = {
  euOnly: boolean;
  expectedVersion: number;
  operationId: string;
};

/** Model-backed features besides the chat model, as reported in `ClientConfig.inferenceFeatures`. */
export type InferenceFeatureId =
  | "web_search"
  | "image_generation"
  | "video_generation"
  | "realtime_voice"
  | "voice_input"
  | "meeting_transcription"
  | "live_transcription"
  | "knowledge_embeddings"
  | "code_search";

/**
 * Why the server switched a feature off. `region_restricted`: the workspace
 * is EU-only and the feature has no EU route here ("Not supported in EU").
 */
export type FeatureUnavailableReason = "region_restricted";

/** One feature's availability for the caller's workspace. */
export type InferenceFeatureAvailability = {
  id: InferenceFeatureId;
  available: boolean;
  unavailableReason: FeatureUnavailableReason | null;
};

/**
 * An organization's privacy choices, after the deployment's limits. A product
 * that embeds Opengeni can only narrow these; `limits` says which are fixed.
 */
export type OrganizationPrivacySettings = {
  organizationId: string;
  /**
   * Whether members can connect machines of their own (Only me machines).
   * Off: only owners and admins can connect new ones; machines already
   * connected keep working. Older servers omit it: members can.
   */
  membersConnectOwnMachines?: boolean;
  /** Who sees new chats and schedules unless the person picks otherwise. */
  defaultVisibility: "private" | "workspace";
  /** Whether people have their own Personal workspace to see and work in. */
  personalWorkspaces: boolean;
  /**
   * The most each person can spend from the organization's credits in their
   * own Personal workspace each calendar month (UTC), in USD micros; null for
   * no limit. Work paid by their own model plans or keys doesn't count.
   */
  personalWorkspaceMonthlyCredits: number | null;
  /**
   * How usage that spends no Opengeni credits (own model plans or keys, or
   * models the deployment pays for where credits aren't billed) counts in a
   * Personal workspace without a budget of its own: "list_price" at list
   * price, "ignore" credits only. Older servers omit it: credits only.
   */
  personalWorkspaceUnbilledUsage?: "ignore" | "list_price";
  /** Whether admins see that other people's Only me schedules exist, and can pause them. */
  adminsSeePrivateSchedules: boolean;
  limits: {
    /** False when this deployment turns Only me off in shared workspaces. */
    onlyMeAllowed: boolean;
    /** True when new chats and schedules always start as Workspace. */
    defaultVisibilityLocked: boolean;
    /** True when admins always see that other people's Only me schedules exist. */
    adminsSeePrivateSchedulesLocked: boolean;
  };
  updatedAt: string | null;
};

export type UpdateOrganizationPrivacySettingsRequest = {
  /** Off: only owners and admins connect new machines of their own. */
  membersConnectOwnMachines?: boolean;
  defaultVisibility?: "private" | "workspace";
  adminsSeePrivateSchedules?: boolean;
  /** Off: people no longer see or start new work in their Personal workspace. */
  personalWorkspaces?: boolean;
  /** USD micros a month per person; null removes the limit. */
  personalWorkspaceMonthlyCredits?: number | null;
  /** "list_price" also counts usage that spends no credits; "ignore" counts only credits. */
  personalWorkspaceUnbilledUsage?: "ignore" | "list_price";
};

/**
 * A session's admin access as the viewer sees it. While `active`, the agent
 * in this session can do what `grantedBy` can manage across the
 * organization, checked live on every action.
 */
export type SessionAdminAccess = {
  active: boolean;
  grantedBy: { subjectId: string; name: string | null } | null;
  grantedAt: string | null;
  /** While active: when it ends by itself, or null for no time limit. */
  expiresAt: string | null;
  /** The organization allows admin access for sessions. */
  allowed: boolean;
  /**
   * The viewer may turn it on, or choose a new time limit while it is on: an
   * owner or admin, in person, on their own session.
   */
  canGrant: boolean;
  /** The viewer may turn it off. */
  canRevoke: boolean;
};

/**
 * How long a session's admin access lasts from now: whole hours from 1 to
 * 720, or null for no time limit. Omitted means one hour.
 */
export type GrantSessionAdminAccessRequest = {
  durationHours?: number | null;
};

/** Full replacement body for `PUT /v1/workspaces/:id/model-policy`. */
export type UpdateWorkspaceModelAccessPolicyRequest = {
  allowedProviders?: string[] | null | undefined;
  allowedModels?: string[] | null | undefined;
  /**
   * True: a listed model also allows its newer versions on the same route.
   * Omitted keeps the saved choice.
   */
  includeNewerModels?: boolean | undefined;
};

/**
 * Connection state of a workspace's Codex (ChatGPT) subscription, returned by
 * `GET /v1/workspaces/:id/codex/status`. `models` are the codex models the
 * workspace can select (projected as ClientModel under their own "no credits"
 * provider group), present only while connected.
 */
export type CodexConnectionStatus = {
  connected: boolean;
  plan?: string | null;
  valid?: boolean;
  expiresAt?: string | null;
  lastError?: string | null;
  models?: ClientModel[];
  /** The account a session runs on when unpinned (label for the in-session indicator). */
  activeAccount?: {
    id: string;
    label?: string | null;
    chatgptAccountId?: string | null;
  } | null;
  /** Live model-catalog probe result for the active account only. */
  activeAccountValid?: boolean;
  /** Cached readiness of any account in the effective worker pool. */
  poolReady?: boolean;
  /** Cached unpinned worker routability; rotation-off remains active-pointer-only. */
  workerRoutable?: boolean;
  /** How many Codex accounts the workspace has connected. */
  accountCount?: number;
  source?: WorkspaceCodexSubscriptionSource;
};

/**
 * `automatic`: Codex is on here; `disabled`: off. The older `workspace` and
 * `organization` values are accepted and mean on.
 */
export type WorkspaceCodexSubscriptionMode =
  | "automatic"
  | "workspace"
  | "organization"
  | "disabled";

export type WorkspaceCodexSubscriptionSource = {
  accountId: string;
  workspaceId: string;
  workspaceKind: "personal" | "shared";
  mode: WorkspaceCodexSubscriptionMode;
  effectiveSource: "workspace" | "organization" | "disabled";
  workspaceAvailable: boolean;
  organizationAvailable: boolean;
  /** @deprecated Always false: no account is set aside. Absent from older servers. */
  workspaceSetAside?: boolean;
  /**
   * How many organization accounts reach this workspace (accounts limited to
   * chosen people aside). Absent from older servers.
   */
  organizationCount?: number;
};

/**
 * One normalized Codex usage window (5h or weekly), camelCase end-to-end (the
 * route normalizes server-side; the web layer never re-hand-types snake_case).
 * `percent` is authoritative; used/limit/remaining are a synthesized 0–100 scale
 * (limit = 100) because the provider gives only a percentage. `remaining =
 * 100 - percent` is the P3 rotation key. Identify the window by `limitWindowSeconds`
 * (18000 ⇒ 5h, 604800 ⇒ weekly), never by position.
 */
export type CodexUsageWindow = {
  used: number;
  limit: number;
  remaining: number;
  percent: number;
  resetAt: string | null;
  resetAfterSeconds: number | null;
  limitWindowSeconds: number;
};

/** The normalized usage payload for one account — the P2/P3 contract. */
export type CodexUsagePayload = {
  status: "ok" | "limit_reached" | "error" | "no-data";
  planType: string | null;
  fiveHour: CodexUsageWindow | null;
  weekly: CodexUsageWindow | null;
  limitReached: boolean;
  fetchedAt: string;
  /** Authoritative count-only summary from /wham/usage; never synthesized rows. */
  rateLimitResetCredits?: { availableCount: number; credits: null } | null;
  /** Present only on an auth/refresh failure path. */
  reason?: "needs_relogin";
  additionalLimits?: Array<{
    limitName: string;
    meteredFeature: string;
    fiveHour: CodexUsageWindow | null;
    weekly: CodexUsageWindow | null;
    unknownWindowExhausted: boolean;
    /** The provider flags this feature limit as spent. */
    limitReached?: boolean;
  }>;
  credits?: {
    hasCredits: boolean;
    unlimited: boolean;
    overageLimitReached: boolean;
    balance: string | null;
  };
};

/** One model a Codex account's current ChatGPT plan was proven not to include. */
export type CodexPlanExcludedModel = {
  /** Product model id, for example `codex/gpt-6-sol`. */
  model: string;
  /** Display name, for example "GPT-6 Sol". */
  label: string;
  excludedAt: string;
  retryAfter: string;
};

/** One connected Codex (ChatGPT) account in a workspace (multi-account P1). Metadata only. */
export type CodexAccount = {
  id: string;
  source?: "workspace" | "organization";
  /**
   * Organization list only: shared workspaces that list the account among
   * their own (it was connected there).
   */
  ownInWorkspaceIds?: string[];
  /** The organization's list only: who the account reaches. */
  reach?: SubscriptionAccountReach;
  /**
   * The workspace whose own account this is, or null for the organization's
   * and personal accounts. In another workspace's list it was shared there by
   * its owner, and that workspace can only remove it. Absent from older servers.
   */
  ownerWorkspaceId?: string | null;
  chatgptAccountId?: string | null;
  label?: string | null;
  email?: string | null;
  plan?: string | null;
  /** When the provider last confirmed `plan` (connect, token refresh, or usage read). */
  planCheckedAt?: string | null;
  /** Plan before the most recent observed plan change, and when that change was seen. */
  planChangedFrom?: string | null;
  planChangedAt?: string | null;
  /**
   * Models the current plan was proven not to include. Each is skipped by
   * automatic selection until `retryAfter` (one request then re-checks it), or
   * until a different plan is observed, for example after refreshing usage.
   */
  planExcludedModels?: CodexPlanExcludedModel[];
  status: "active" | "needs_relogin" | "error";
  active: boolean;
  expiresAt?: string | null;
  lastRefreshAt?: string | null;
  /** When the account was last signed in (connected or reconnected); null when unknown. */
  signedInAt?: string | null;
  lastError?: string | null;
  // P2 CACHED usage (built from the persisted columns; renders bars off
  // listCodexAccounts with no second call). null until the first live refresh.
  fiveHour?: CodexUsageWindow | null;
  weekly?: CodexUsageWindow | null;
  usageCheckedAt?: string | null;
  // P3 rotation cooldown: ISO timestamp until which this account is cooling-down
  // (rotated-off after a usage cap). null/absent ⇒ not cooling.
  exhaustedUntil?: string | null;
  /** Controls only NEW automatic allocations. */
  extraCreditsEnabled?: boolean;
  extraCreditsVersion?: number;
  extraCreditsUpdatedAt?: string | null;
  allocatorEnabled: boolean;
  /** Independent OCC sequence; credential/token `version` is never exposed. */
  allocatorVersion: number;
  allocatorUpdatedAt?: string | null;
  /** Cached authoritative summary count, never detailed redemption authority. */
  resetCreditAvailableCount?: number | null;
  resetCreditsCheckedAt?: string | null;
  /** True when this exact credential is the workspace's independent Apps credential. */
  appsDesignated: boolean;
  /** True only for the scoped managed human who connected it. */
  canEnableApps: boolean;
};

export type CodexResetCredit = {
  id: string;
  resetType: "codexRateLimits" | "unknown";
  status: "available" | "redeeming" | "redeemed" | "unknown";
  /** Unix seconds from the provider contract. */
  grantedAt: number;
  /** Unix seconds, or null when the provider reports no expiry. */
  expiresAt: number | null;
  title: string | null;
  description: string | null;
  /** True only for fresh, complete, owning-human provider detail. */
  actionable: boolean;
};

/** Owning-human recovery metadata. It contains no token, browser-session hash, or provider key. */
export type CodexResetRedemptionRecovery = {
  attemptId: string;
  creditId: string;
  status: "provider_started" | "completed";
  outcome: "reset" | "nothingToReset" | "noCredit" | "alreadyRedeemed" | null;
  providerStartedAt: string | null;
  completedAt: string | null;
  createdAt: string;
  updatedAt: string;
};

export type CodexAccountOverview = {
  accountId: string;
  usage: {
    source: "provider" | "cache" | "none";
    fetchedAt: string | null;
    stale: boolean;
    error: string | null;
    value: CodexUsagePayload | null;
  };
  resetCredits: {
    source: "provider" | "cache" | "none";
    fetchedAt: string | null;
    stale: boolean;
    error: string | null;
    detailState: "detailed" | "count_only" | "capped" | "unsupported" | "unknown" | "error";
    detailsComplete: boolean;
    availableCount: number | null;
    credits: CodexResetCredit[];
  };
  canRedeem: boolean;
  /** Secret-free reason redemption is owner-actionable or view-only. */
  redemptionAccess: {
    ownership: "current_human" | "unowned" | "different_human" | "managed_human_unavailable";
    /** A direct managed-cookie admin may claim only an unowned same-provider row by reconnecting. */
    canClaimUnownedViaReconnect: boolean;
  };
  /** Owning managed-cookie human may replay durable completion without a healthy provider token. */
  canResumeRedemption: boolean;
  /** Durable owner-scoped ambiguity/completion discovery; never redemption authority for agents. */
  redemptions: CodexResetRedemptionRecovery[];
};

/** Independently settled live overview keyed by workspace credential id. */
export type CodexOverviewResponse = {
  accounts: Record<string, CodexAccountOverview>;
};

export type CodexAllocatorUpdate = {
  allocatorEnabled: boolean;
  allocatorVersion: number;
  allocatorUpdatedAt: string | null;
  changed: boolean;
};

/** Per-workspace Codex rotation/active settings. New servers return `sharded`. */
export type CodexRotationSettings = {
  rotationEnabled: boolean;
  rotationStrategy: "sharded" | "most_remaining" | "round_robin" | "drain_then_next";
  activeCredentialId: string | null;
};

/** GET /codex/accounts — the accounts list + the workspace active pointer + settings. */
export type CodexAccountsResponse = {
  accounts: CodexAccount[];
  activeAccountId: string | null;
  source?: WorkspaceCodexSubscriptionSource;
  /** Added by Apps-aware servers; absent on older same-major deployments. */
  apps?: {
    available: boolean;
    credentialId: string | null;
    version: number;
    designatedAt: string | null;
    canDisable: boolean;
  };
  settings: CodexRotationSettings;
};

export type OrganizationCodexAccountsResponse = Omit<CodexAccountsResponse, "apps" | "source">;

/** Session-authorized choices: the accepted pool for a capacity wait, otherwise
 * the current pool for the next turn. Current execution may use another pool. */
export type SessionCodexAccountsResponse = Omit<CodexAccountsResponse, "apps" | "source"> & {
  currentSelection: { credentialId: string | null; waiting: boolean } | null;
  currentAccount: CodexAccount | null;
  pinnedAccountId: string | null;
  lastAccountId: string | null;
};

export type CodexAppsUpdate = {
  credentialId: string | null;
  version: number;
  designatedAt: string | null;
  changed: boolean;
};

/** Payload of a `codex.account.switched` session event. */
export type CodexAccountSwitchedPayload = {
  fromAccountId: string | null;
  toAccountId: string;
  reason: "manual" | "exhausted" | "rotation";
};

/** Device-code start: show `userCode` at `verificationUri`, then poll with `state`. */
export type CodexConnectStart = {
  userCode: string;
  verificationUri: string;
  intervalSeconds: number;
  state: string;
};

/** Poll result: keep polling on `pending`, restart on `expired`, done on `connected`. */
export type CodexConnectPoll =
  | { status: "pending" }
  | { status: "expired" }
  | {
      status: "connected";
      plan?: string | null;
      accountId?: string;
      isActive?: boolean;
      /**
       * Opengeni's Codex models this account offers, read once from its live
       * model list at connect time. Absent when that read failed.
       */
      models?: Array<{ id: string; label: string }>;
    };

/**
 * Who an account in the organization's list reaches: the workspace that owns
 * it (its own account, used only there), every workspace including new ones,
 * chosen shared workspaces, Personal workspaces, or chosen people.
 */
export type SubscriptionAccountReach = {
  /** The workspace whose own account this is, or null for an organization account. */
  ownerWorkspaceId: string | null;
  /** Every shared workspace, including ones created later. */
  everyWorkspace: boolean;
  /** The shared workspaces it reaches, when not every one. */
  workspaceIds: string[];
  /** Every Personal workspace. */
  personalWorkspaces: boolean;
  /** How many chosen people, or null when it is not limited to people. */
  people: number | null;
};

/** Explicit authority of one connected SuperGrok/xAI subscription account. */
export type SuperGrokAccountScope = "workspace" | "user" | "organization";

/** Metadata-only connected SuperGrok account. Secret OAuth material never crosses the API. */
export type SuperGrokAccount = {
  id: string;
  /** The organization's list only: who the account reaches. */
  reach?: SubscriptionAccountReach;
  plan?: string | null;
  scope: SuperGrokAccountScope;
  subject: string;
  email?: string | null;
  label?: string | null;
  status: "active" | "needs_relogin" | "error";
  active: boolean;
  expiresAt?: string | null;
  lastRefreshAt?: string | null;
  /** When the account was last signed in (connected or reconnected); null when unknown. */
  signedInAt?: string | null;
  lastError?: string | null;
  allocatorEnabled: boolean;
  allocatorVersion: number;
  allocatorUpdatedAt?: string | null;
  exhaustedUntil?: string | null;
  quota?: {
    usedPercent: number | null;
    periodStart: string | null;
    periodEnd: string | null;
    subscriptionTier: string | null;
    checkedAt: string | null;
  } | null;
};

export type SuperGrokRotationSettings = {
  rotationEnabled: boolean;
  rotationStrategy: "sharded";
  activeCredentialId: string | null;
};

/** GET /supergrok/accounts — visible accounts plus the workspace active pointer. */
export type SuperGrokAccountsResponse = {
  source?: "workspace" | "user" | "organization";
  organizationId?: string;
  accounts: SuperGrokAccount[];
  activeAccountId: string | null;
  settings: SuperGrokRotationSettings;
};

export type SuperGrokConnectionStatus = {
  connected: boolean;
  valid?: boolean;
  accountCount?: number;
  models?: ClientModel[];
  activeAccount?: {
    id: string;
    label?: string | null;
    subject?: string | null;
    scope: SuperGrokAccountScope;
  } | null;
};

/** Workspace is the deliberately simple/default connection authority. */
export type SuperGrokConnectStart = {
  userCode: string;
  verificationUri: string;
  verificationUriComplete?: string | null;
  intervalSeconds: number;
  expiresInSeconds: number;
  scope: SuperGrokAccountScope;
  state: string;
};

export type SuperGrokConnectPoll =
  | { status: "pending" | "slow_down"; intervalSeconds?: number }
  | { status: "expired" | "denied" }
  | {
      status: "connected";
      accountId: string;
      scope: SuperGrokAccountScope;
      isActive: boolean;
      email?: string | null;
    };

export type SuperGrokAllocatorUpdate = {
  allocatorEnabled: boolean;
  allocatorVersion: number;
  allocatorUpdatedAt: string | null;
  changed: boolean;
};

/** Remaining usage/limits for one account. `usage` is the normalized P2 payload. */
export type CodexUsage = {
  status: "ok" | "limit_reached" | "error" | "no-data";
  usage: CodexUsagePayload | null;
};

/** Batched live-refresh response, keyed by credential id; each entry independently statused. */
export type CodexUsageMap = Record<string, CodexUsage>;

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

export { OPENGENI_BROWSER_RESPONSE_HEADERS } from "@opengeni/contracts/browser-response-headers";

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
   * `false` when a host's session proxy turns live voice off
   * (`createSessionProxyHandler({ realtimeVoice: false })`), so UIs hide the
   * voice button; `true` when the host explicitly offers it to end users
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
   * without activity a session (unless kept live) becomes read-only.
   */
  sessionArchive?: { enabled: true; idleDays: number } | undefined;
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

export type AccountRole = "owner" | "admin" | "member";

export type AccessPrincipalKind =
  | "human_session"
  | "agent_attempt"
  | "service"
  | "api_key"
  | "configured_key";

export type AccountGrant = {
  accountId: string;
  subjectId: string;
  subjectLabel?: string | undefined;
  role?: AccountRole | undefined;
  permissions: Permission[];
  metadata?: Record<string, unknown> | undefined;
};

export type AccessGrant = {
  workspaceId: string;
  accountId: string;
  subjectId: string;
  subjectLabel?: string | undefined;
  permissions: Permission[];
  /** Explicit policies never expand `workspace:admin` into unselected permissions. */
  permissionMode?: "legacy" | "explicit" | undefined;
  principalKind?: AccessPrincipalKind | undefined;
  metadata?: Record<string, unknown> | undefined;
  serviceInitiator?: ServiceTurnInitiator | undefined;
  serviceInitiatorContext?: ServiceTurnInitiatorContext | undefined;
};

/**
 * Authority of a directly used organization or workspace API key, separate
 * from the caller's account and workspace grants. Full organization keys can
 * provision shared workspaces, external members, and sessions through `asUser`;
 * those user requests additionally need the user's live membership.
 * Organization-key scope excludes Personal workspaces. Neither key kind bypasses
 * session visibility or the explicit `secrets:read` permission requirement.
 */
export type AccessCredential = {
  kind: "organization_api_key" | "workspace_api_key";
  /** Organization keys only; omitted for workspace keys. */
  access?: OrganizationApiKeyAccess | undefined;
  /** The key's organization id. */
  accountId: string;
  /** Null for an organization key; `workspaceScope` selects shared workspaces, never Personal. */
  workspaceId: string | null;
  /**
   * Effective workspace permissions, with admin expansion only for legacy keys. Excludes
   * account-only permissions and includes `secrets:read` only when explicitly
   * granted. Explicit policies grant exactly their selected permissions.
   */
  effectiveWorkspacePermissions: Permission[];
  /** Organization keys only; the preset label never adds permissions. */
  policy?: OrganizationAccessPolicy | undefined;
  /** Organization keys only; omitted on older servers. */
  workspaceScope?: OrganizationWorkspaceScope | undefined;
  /** Plain-language explanation of the key's scope and limits. */
  note: string;
};

/** Caller identity, grants, defaults, and optional direct API-key authority. */
export type AccessContext = {
  mode: ProductAccessMode;
  subjectId: string;
  subjectLabel?: string | undefined;
  accountGrants: AccountGrant[];
  workspaceGrants: AccessGrant[];
  defaultAccountId: string | null;
  defaultWorkspaceId: string | null;
  /**
   * Direct API-key authority; omitted for `asUser`/external actors, humans,
   * delegated tokens, other caller contexts, and older servers. Existing grants
   * are unchanged. Full organization keys can provision shared workspaces,
   * external members, and `asUser` sessions; user requests still need live
   * membership. Organization-key scope excludes Personal workspaces. Neither key
   * kind bypasses session visibility or the explicit `secrets:read` requirement.
   */
  credential?: AccessCredential | undefined;
};

export type ManagedOrganizationMembership = {
  id: string;
  organizationId: string;
  status: "active";
  personalWorkspaceId: string;
  /**
   * False when the organization turned Personal workspaces off: the person no
   * longer sees or starts new work there. Absent means on.
   */
  personalWorkspacesEnabled?: boolean | undefined;
  /**
   * The person's current answer to "How do you want to use Opengeni?" for
   * this organization: get help with everyday things, add agents to a product,
   * or run agents in the cloud. Absent when the server keeps no answer for them.
   */
  signupUseCase?: "everyday" | "embed" | "cloud" | undefined;
};

export type ListManagedOrganizationMembershipsResponse = {
  memberships: ManagedOrganizationMembership[];
};

export type UserResourceKind =
  | "connection"
  | "document"
  | "variable_set"
  | "rig"
  | "connected_machine"
  | "subscription_connection";
export type UserResourceGrantAction =
  | "connection.use"
  | "document.read"
  | "variable_set.use"
  | "rig.use"
  | "connected_machine.use"
  | "subscription_connection.use";
export type UserResourceAuthorityGrant = {
  grantId: string;
  targetWorkspaceId: string;
  targetSessionId: string | null;
  action: UserResourceGrantAction;
  mode: "once" | "session" | "always";
  context: "user_private" | "workspace_shared";
  authorityEpoch: number | null;
  generation: number;
  status: "active" | "consumed" | "revoked" | "expired";
  expiresAt: string | null;
  delegation: UserResourceDelegation;
};
export type UserResourceAuthoritySummary = {
  authorityId: string;
  resourceKind: UserResourceKind;
  resourceId: string;
  originWorkspaceId: string | null;
  generation: number;
  status: "active" | "retained" | "revoked";
  grants: UserResourceAuthorityGrant[];
};
export type ListUserResourceAuthoritiesOptions = {
  resourceKind: Exclude<UserResourceKind, "connection">;
  cursor?: string | undefined;
  limit?: number | undefined;
};
export type ListUserResourceAuthoritiesResponse = {
  scope: "user";
  authorities: UserResourceAuthoritySummary[];
  nextCursor: string | null;
};
export type IssueUserResourceGrantRequest =
  | {
      scope: "user";
      resourceKind: Exclude<UserResourceKind, "connection">;
      mode: "session";
      context: "user_private" | "workspace_shared";
      sessionId: string;
      expectedAuthorityEpoch: number;
      workspaceSharedAcknowledged?: boolean | undefined;
    }
  | {
      scope: "user";
      /** `connection` turns your own login on for your messages in this
       * workspace (its `authorityId` from `listOwnConnectionAccounts`). */
      resourceKind: UserResourceKind;
      mode: "always";
      context: "user_private" | "workspace_shared";
      sessionId?: null | undefined;
      expectedAuthorityEpoch?: null | undefined;
      workspaceSharedAcknowledged?: boolean | undefined;
    };
export type UserResourceGrantMutationResponse = {
  scope: "user";
  grant: UserResourceAuthorityGrant;
};
export type RevokeUserResourceGrantResponse = {
  scope: "user";
  grant: {
    grantId: string;
    generation: number;
    status: "revoked";
    revokedAt: string;
  };
};
/** Your own things that you turn on workspace by workspace. */
export type OwnResourceReachKind = "connection" | "subscription_connection" | "connected_machine";
/** One of your workspaces in "Where it works" for your own login, plan or machine. */
export type OwnResourceReachWorkspace = {
  workspaceId: string;
  name: string;
  /** Your Personal workspace. */
  personal: boolean;
  /** The workspace this was asked from. */
  current: boolean;
  /** It works here for your own messages. Nobody else's messages ever use it. */
  on: boolean;
  /** Always on here: logins and plans in your Personal workspace. */
  alwaysOn: boolean;
  /** You may turn it on or off here. */
  canChange: boolean;
  /**
   * A connector's login whose connector this shared workspace hasn't turned
   * on: nothing here uses it yet, even when it is on. Turning it on here
   * turns the connector on too, for each person's own account, where you
   * may. Absent otherwise.
   */
  connectorOff?: boolean;
};
export type OwnResourceReachResponse = {
  resourceKind: OwnResourceReachKind;
  resourceId: string;
  /** Your Personal workspace first, then by name. */
  workspaces: OwnResourceReachWorkspace[];
};
export type SetOwnResourceReachRequest = {
  resourceKind: OwnResourceReachKind;
  resourceId: string;
  on: boolean;
};
export type SetOwnResourceReachResponse = { workspace: OwnResourceReachWorkspace };
/** One of your own logins, model plans or machines, with where it works. */
export type OwnResource = {
  resourceKind: OwnResourceReachKind;
  resourceId: string;
  /** A login's or plan's account (its email when known), or a machine's name. */
  name: string;
  /** Login: the service it signs in to. Plan: the provider (`codex`, `claude`, `xai`). Machine: null. */
  provider: string | null;
  /** Plan only: the plan the provider reports, when known. */
  plan: string | null;
  /** Your Personal workspace first, then by name. */
  workspaces: OwnResourceReachWorkspace[];
};
export type OwnResourcesResponse = {
  /** Logins, then plans, then machines, each by name. */
  resources: OwnResource[];
};

export type OrganizationMembershipRole = "owner" | "admin" | "member";
export type WorkspaceMemberRole = "viewer" | "member" | "admin" | "custom";
export type AssignableWorkspaceMemberRole = "viewer" | "member" | "admin";
export type OrganizationUserSetupDelivery = {
  id: string;
  state: "pending" | "sent" | "failed" | "outcome_unknown" | "revoked";
  attemptCount: number;
  revision: number;
  errorClass: string | null;
  retryState: "available" | "reconciliation_required" | "unavailable";
  sentAt: string | null;
  updatedAt: string;
};
export type OrganizationInvitation = {
  id: string;
  organizationId: string;
  organizationName: string | null;
  targetEmail: string;
  targetName: string | null;
  initialWorkspaceIds: string[];
  role: OrganizationMembershipRole;
  status: "pending" | "accepted" | "revoked" | "expired";
  revision: number;
  expiresAt: string;
  acceptedMembershipId: string | null;
  createdAt: string;
  updatedAt: string;
  delivery: OrganizationUserSetupDelivery | null;
};
export type OrganizationMember = {
  id: string;
  organizationId: string;
  subjectId: string;
  name: string | null;
  email: string | null;
  role: OrganizationMembershipRole;
  status: "provisioning" | "active" | "suspended" | "revoked";
  authorizationRevision: number;
  personalWorkspaceId: string | null;
  revokedAt: string | null;
  personalRetentionUntil: string | null;
  createdAt: string;
  updatedAt: string;
};
export type OrganizationAdministrationMemberWorkspaceAccess = {
  workspaceId: string;
  workspaceName: string;
  membershipId: string;
  role: WorkspaceMemberRole;
  updatedAt: string;
};
export type OrganizationAdministrationMember = {
  id: string;
  organizationId: string;
  subjectId: string;
  name: string | null;
  email: string | null;
  role: OrganizationMembershipRole;
  status: "provisioning" | "active" | "suspended" | "revoked";
  authorizationRevision: number;
  /** The member's first shared-workspace grants in name order (at most 50). */
  sharedWorkspaceAccess: OrganizationAdministrationMemberWorkspaceAccess[];
  /** How many shared workspaces the member can use; may exceed the preview. */
  sharedWorkspaceCount: number;
  revokedAt: string | null;
  createdAt: string;
  updatedAt: string;
};
/**
 * An end user an embedding product manages through the API (`asUser`). Not an
 * organization member: never in the member list, seats or people pickers.
 * Suspend or remove one with `updateOrganizationMember` and its `id`.
 */
export type OrganizationProductUser = {
  /** The organization membership id. */
  id: string;
  organizationId: string;
  subjectId: string;
  /** The product's namespace for its ids (`identity.source`). */
  source: string | null;
  /** The product's own id for the user (`asUser(id)`), when known. */
  externalId: string | null;
  /** The name the product sent; display only. */
  displayName: string | null;
  /** The email the product sent, as given; display only. */
  email: string | null;
  status: "provisioning" | "active" | "suspended";
  authorizationRevision: number;
  /** The first shared-workspace grants in name order (at most 50). */
  sharedWorkspaceAccess: OrganizationAdministrationMemberWorkspaceAccess[];
  /** How many shared workspaces the product user can use; may exceed the preview. */
  sharedWorkspaceCount: number;
  createdAt: string;
  updatedAt: string;
};
/** One page of product users, by source and then name. */
export type ListOrganizationProductUsersResponse = {
  productUsers: OrganizationProductUser[];
  nextCursor: string | null;
  /** Every product user the query matches, across pages. */
  total: number;
};
export type OrganizationSummary = {
  id: string;
  name: string;
  createdAt: string;
  updatedAt: string;
};
export type OrganizationWorkspaceAccessMember = {
  membershipId: string;
  organizationMembershipId: string | null;
  subjectId: string;
  name: string | null;
  email: string | null;
  subjectLabel: string | null;
  principalKind: "human" | "service";
  organizationRole: OrganizationMembershipRole | null;
  role: WorkspaceMemberRole;
  permissions: string[];
  createdAt: string;
  updatedAt: string;
};
export type OrganizationWorkspaceAccess = {
  id: string;
  name: string;
  slug: string | null;
  createdAt: string;
  updatedAt: string;
  /** Every access row of the workspace; `members` is one page of them. */
  memberCount: number;
  /** One page of the roster in name order. */
  members: OrganizationWorkspaceAccessMember[];
  /** Pass as `memberCursor` for the roster's next page; null when this page ends it. */
  membersNextCursor: string | null;
};
export type OrganizationAdministrationOverview = {
  organization: OrganizationSummary;
  roles: OrganizationWorkspaceRoleDefinition[];
  /** Every shared workspace in the organization, whatever the page or query. */
  workspaceCount: number;
  /** One page of shared workspaces in name order. */
  workspaces: OrganizationWorkspaceAccess[];
  /** Pass as `cursor` (with the same query) for the next page; null at the end. */
  nextCursor: string | null;
};
export type OrganizationAdministrationOverviewQuery = {
  cursor?: string;
  /** Workspaces per page, 0-200 (default 200); 0 reads only the summary. */
  limit?: number;
  /** Case-insensitive part of a workspace name. */
  query?: string;
  /** Access rows per workspace, 0-200 (default 100). */
  memberLimit?: number;
  /** Only this organization member's access in each roster. */
  organizationMembershipId?: string;
};
export type OrganizationWorkspaceAccessQuery = {
  memberCursor?: string;
  memberLimit?: number;
  organizationMembershipId?: string;
};
export type OrganizationWorkspaceRoleDefinition = {
  role: AssignableWorkspaceMemberRole;
  label: string;
  description: string;
  permissions: Permission[];
};
export type OrganizationPrivateSessionSettings = {
  organizationId: string;
  enabled: boolean;
  available: boolean;
  version: number;
  updatedAt: string;
  changed?: boolean;
};
export type CreateOrganizationWorkspaceRequest = {
  name: string;
  operationId: string;
};
export type UpdateOrganizationWorkspaceRequest = {
  name: string;
  expectedUpdatedAt: string;
  operationId: string;
};
export type PutOrganizationWorkspaceMemberRequest =
  | {
      role: AssignableWorkspaceMemberRole;
      expectedUpdatedAt: string | null;
      operationId: string;
    }
  | {
      role: "custom";
      permissions: Permission[];
      expectedUpdatedAt: string | null;
      operationId: string;
    };
export type RevokeOrganizationWorkspaceMemberRequest = {
  expectedUpdatedAt: string;
  operationId: string;
};
export type RevokeOrganizationWorkspaceMemberResponse = {
  removed: boolean;
  replay: boolean;
};
export type CreateOrganizationRequest = {
  name: string;
  operationId: string;
};
export type CreateOrganizationResponse = {
  organization: OrganizationSummary;
  workspaceId: string;
};
export type CreateAdditionalOrganizationRequest = {
  name: string;
  workspaceName: string;
  operationId: string;
};
export type CreateAdditionalOrganizationResponse = {
  organization: OrganizationSummary;
  workspaceId: string;
  personalWorkspaceId: string;
};
export type UpdateOrganizationNameRequest = {
  name: string;
  expectedUpdatedAt: string;
  operationId: string;
};
export type UpdateOrganizationPrivateSessionSettingsRequest = {
  enabled: boolean;
  expectedVersion: number;
  operationId: string;
};
export type OrganizationRetentionPolicy = {
  organizationId: string;
  mode: "retain" | "delete_after";
  retentionDays: number | null;
  version: number;
  updatedAt: string;
};
export type OrganizationRecoveryPolicyState =
  | "pending_acceptance"
  | "active"
  | "degraded"
  | "superseded"
  | "disabled";
export type OrganizationRecoveryOperationState =
  | "collecting"
  | "cooling"
  | "executed"
  | "cancelled"
  | "expired"
  | "superseded";
export type OrganizationRecoveryUnavailableReason =
  | "no_policy"
  | "pending_acceptance"
  | "degraded"
  | "disabled"
  | "identity_unavailable";
export type OrganizationRecoveryMemberSummary = {
  membershipId: string;
  name: string | null;
  email: string | null;
};
export type OrganizationRecoveryCustodian = OrganizationRecoveryMemberSummary & {
  ordinal: number;
  enrollmentState: "pending_acceptance" | "accepted" | "ineligible";
  acceptedAt: string | null;
};
export type OrganizationRecoveryPolicy = {
  id: string;
  organizationId: string;
  revision: number;
  state: OrganizationRecoveryPolicyState;
  custodians: OrganizationRecoveryCustodian[];
  createdAt: string;
  updatedAt: string;
};
export type OrganizationRecoveryApproval = OrganizationRecoveryMemberSummary & {
  approvedAt: string;
};
export type OrganizationRecoveryOperation = {
  id: string;
  organizationId: string;
  policyId: string;
  policyRevision: number;
  revision: number;
  state: OrganizationRecoveryOperationState;
  target: OrganizationRecoveryMemberSummary;
  approvals: OrganizationRecoveryApproval[];
  approvalCount: number;
  quorumAt: string | null;
  executableAt: string | null;
  expiresAt: string;
  executedAt: string | null;
  cancelledAt: string | null;
  notificationJournaled: boolean;
  createdAt: string;
  updatedAt: string;
};
export type OrganizationRecoveryCapabilities = {
  configure: boolean;
  accept: boolean;
  disable: boolean;
  start: boolean;
  approve: boolean;
  cancel: boolean;
  execute: boolean;
};
export type OrganizationRecoveryOverview = {
  organizationId: string;
  availability: "available" | "recovery_unavailable";
  unavailableReason: OrganizationRecoveryUnavailableReason | null;
  recentReauthenticationAt: string | null;
  eligibleMembers: OrganizationRecoveryMemberSummary[];
  policy: OrganizationRecoveryPolicy | null;
  operation: OrganizationRecoveryOperation | null;
  capabilities: OrganizationRecoveryCapabilities;
};
export type ConfigureOrganizationRecoveryPolicyRequest = {
  custodianMembershipIds: [string, string, string];
  expectedPolicyRevision: number;
  operationId: string;
};
export type AcceptOrganizationRecoveryCustodyRequest = {
  expectedPolicyRevision: number;
  operationId: string;
};
export type DisableOrganizationRecoveryPolicyRequest = AcceptOrganizationRecoveryCustodyRequest;
export type StartOrganizationRecoveryOperationRequest = {
  targetMembershipId: string;
  expectedPolicyRevision: number;
  operationId: string;
};
export type OrganizationRecoveryOperationCommandRequest = {
  expectedOperationRevision: number;
  operationId: string;
};
export type OrganizationRecoveryMutationResponse = {
  replay: boolean;
  overview: OrganizationRecoveryOverview;
};
export type CreateOrganizationInvitationRequest = {
  email: string;
  name?: string;
  initialWorkspaceIds?: string[];
  role?: OrganizationMembershipRole;
  expiresAt: string;
  operationId: string;
};
export type AcceptOrganizationInvitationRequest = {
  expectedRevision: number;
  operationId: string;
};
export type RevokeOrganizationInvitationRequest = AcceptOrganizationInvitationRequest;
export type PreviewOrganizationUserSetupRequest = { token: string };
export type OrganizationUserSetupPreview =
  | { state: "unavailable" | "expired" | "revoked" | "completed" }
  | {
      state: "pending";
      organizationId: string;
      organizationName: string;
      targetEmail: string;
      targetName: string | null;
      organizationRole: OrganizationMembershipRole;
      sharedWorkspaceAccess: Array<{
        workspaceId: string;
        workspaceName: string;
        role: AssignableWorkspaceMemberRole;
      }>;
      expiresAt: string;
    };
export type RetryOrganizationUserSetupDeliveryRequest = { operationId: string };
export type UpdateOrganizationMemberRequest = {
  kind: "change_role" | "suspend" | "reactivate" | "offboard";
  role?: OrganizationMembershipRole;
  expectedAuthorizationRevision: number;
  operationId: string;
  reason?: string;
};
export type UpdateOrganizationRetentionPolicyRequest = {
  mode: "retain" | "delete_after";
  retentionDays: number | null;
  expectedVersion: number;
  operationId: string;
};
export type ListOrganizationInvitationsPageResponse = {
  invitations: OrganizationInvitation[];
  nextCursor: string | null;
};
export type ListOrganizationMembersResponse = {
  members: OrganizationAdministrationMember[];
};
export type ListOrganizationAdministrationMembersResponse = {
  members: OrganizationAdministrationMember[];
};
/** An active person in the organization, by name only. */
export type OrganizationMemberName = {
  /** The organization membership id. */
  id: string;
  name: string | null;
  you: boolean;
};
/** `available` is false until the deployment's database grants the names list. */
export type ListOrganizationMemberNamesResponse = {
  available: boolean;
  members: OrganizationMemberName[];
};
export type AcceptOrganizationInvitationResponse = {
  invitation: OrganizationInvitation;
  membership: OrganizationMember;
};

export type Workspace = {
  id: string;
  accountId: string;
  kind: "personal" | "shared";
  name: string;
  slug: string | null;
  externalSource: string | null;
  externalId: string | null;
  agentInstructions: string | null;
  settings: Record<string, unknown>;
  inferenceControl: {
    timer?: WorkspacePauseTimer | null | undefined;
    serverTime?: string | undefined;
    state: "active" | "paused";
    revision: number;
    reason: string | null;
    changedBy: string | null;
    changedAt: string | null;
  };
  defaultRigId?: string | null;
  createdAt: string;
  updatedAt: string;
};

/**
 * One page of the caller's workspaces, newest first. Pass `nextCursor` back
 * as `cursor` for the next page; null means there are no more.
 */
export type WorkspaceListPage = {
  workspaces: Workspace[];
  nextCursor: string | null;
};

export type WorkspaceListPageOptions = {
  /** Workspaces per page, 1 to 200; the API's default is 100. */
  limit?: number;
  cursor?: string;
};

export type WorkspaceDefaultExecutionTarget =
  | { kind: "managed" }
  | { kind: "machine"; targetSandboxId: string };

/**
 * `GET/PUT /v1/workspaces/:id/my-default-execution-target`: the caller's own
 * placement for the new chats they start in the workspace ("Your default
 * machine"). Null follows the workspace default. `usable` is false when the
 * saved machine is no longer available to them.
 */
export type MemberDefaultExecutionTarget = {
  target: WorkspaceDefaultExecutionTarget | null;
  usable: boolean;
};

/**
 * `/v1/workspaces/:id/personal-instructions`: the caller's own standing
 * instruction text in the workspace (Knowledge > Instructions > Personal).
 * Only they can read or change it.
 */
export type PersonalInstructionRevision = {
  id: string;
  content: string;
  source: "human" | "agent" | "undo";
  status: "applied" | "pending" | "dismissed";
  baseRevisionId: string | null;
  sessionId: string | null;
  reason: string | null;
  createdAt: string;
  decidedAt: string | null;
};

export type PersonalInstructions = {
  content: string;
  revisionId: string | null;
  /** Compare-and-set version for the next save. */
  version: number;
  changedAt: string | null;
  /** Agent suggestions waiting for Apply or Dismiss, newest first. */
  pending: PersonalInstructionRevision[];
};

export type PersonalInstructionHistory = {
  currentRevisionId: string | null;
  revisions: PersonalInstructionRevision[];
};

export type PersonalInstructionChange = {
  revision: PersonalInstructionRevision;
  state: "applied" | "pending" | "dismissed" | "undone" | "superseded";
  /** The text this change replaced (or would replace, while pending). */
  previousContent: string;
};

export type WorkspaceSettings = {
  /** Exact product-model preferences. Invalid/newer values are ignored per model. */
  modelCompactionThresholds?: unknown;
  memoryEnabled?: boolean | undefined;
  /** Reversible Memory V1 prompt composition rollout. */
  memoryPromptMode?: "legacy_standing" | "retrieval_only" | undefined;
  /** Model policy inherited by new chats and scheduled tasks. */
  sessionDefaults?: WorkspaceSessionDefaults | undefined;
  /** Exact capability selection inherited by new top-level sessions. */
  sessionToolDefaults?: WorkspaceSessionToolDefaults | undefined;
  /** Allowlisted sandbox image for new managed boxes; absent uses the deployment image. */
  defaultSandboxImage?: string | null | undefined;
  /** Placement for new chats; null follows the deployment default. */
  defaultExecutionTarget?: WorkspaceDefaultExecutionTarget | null | undefined;
  voiceInput?: WorkspaceVoiceInputSettings | undefined;
  transcription?: WorkspaceTranscriptionPolicy | undefined;
  maxNestedAgentDepth?: number | null | undefined;
  /** Default for new Codex sessions; absent ⇒ remote_v2. */
  codexCompactionDefault?: "remote_v2" | "portable" | undefined;
  /**
   * @deprecated No longer has any effect: chats always keep every earlier
   * turn's tool output.
   */
  earlierTurnToolOutput?: "keep" | "clear" | null | undefined;
  /** Whether agents may invoke the built-in structured human-input tool. */
  agentHumanInputEnabled?: boolean | undefined;
  /**
   * What an ordinary Send does in the console composer while the agent is
   * working: `queue` (absent) runs it after the current turn, `steer` has the
   * agent read it at its next model step.
   */
  busySend?: "queue" | "steer" | undefined;
  /** Whether agents get the Jev-backed code_search tool; absent or null follows the deployment. */
  codeSearchEnabled?: boolean | null | undefined;
  /**
   * Realtime voice settings by realtime model id. Read one model's settings
   * from the realtime model catalog's `workspaceVoiceSettings`.
   */
  realtimeVoice?: Record<string, unknown> | undefined;
  /** The workspace's default realtime voice model; null or absent follows the organization. */
  realtimeDefaultModel?: string | null | undefined;
  slackReactionSummon?: WorkspaceSlackReactionSummonSettings | undefined;
  /** Slack orchestration notices; both default off when absent or invalid. */
  slackOrchestrationNotices?: WorkspaceSlackOrchestrationNoticeSettings | undefined;
  /** False blocks every model billed in Opengeni credits; absent allows them. */
  allowCreditModels?: boolean | undefined;
  [key: string]: unknown;
};

export type WorkspaceSessionDefaults = {
  model: string;
  reasoningEffort: ReasoningEffort;
};

export type WorkspaceSessionToolDefaults = {
  inheritConnectedMcpServers?: boolean | undefined;
  mcpServerIds?: string[];
  firstPartyMcpTools?: FirstPartyMcpToolName[];
};

export type WorkspaceSlackReactionSummonSettings = {
  enabled: boolean;
  emoji: "genie";
  channelPolicy: { mode: "bot_member" } | { mode: "allowlist"; channelIds: string[] };
};

/**
 * Per-workspace switches for the two Slack orchestration notices. Both are off
 * unless the workspace explicitly turned them on.
 */
export type WorkspaceSlackOrchestrationNoticeSettings = {
  /** Post a pointer card when a child worker blocks on input or an approval. */
  childRequiresAction?: boolean | undefined;
  /** Post one line when a goal pauses for budget or the continuation cap. */
  goalPaused?: boolean | undefined;
};

export type SlackReactionChannel = {
  id: string;
  name: string | null;
  isPrivate: boolean;
};

export type SlackReactionChannelListResponse = {
  channels: SlackReactionChannel[];
  nextCursor: string | null;
};

export type SlackChannelRoute = {
  slackChannelId: string;
  targetWorkspaceId: string;
  targetWorkspaceName: string | null;
  /** Set when a Slack agent answers in this channel. */
  slackAgentId?: string | null | undefined;
  slackAgentName?: string | null | undefined;
  source: "picker" | "admin";
  updatedAt: string;
};

export type SlackChannelRouteListResponse = {
  routes: SlackChannelRoute[];
  routingEnabled: boolean;
};

export type UpdateSlackChannelRoutesRequest = {
  connectionId: string;
  routes: Array<{
    slackChannelId: string;
    targetWorkspaceId: string | null;
    /** A Slack agent working in `targetWorkspaceId`; omitted or null is plain Opengeni. */
    slackAgentId?: string | null | undefined;
  }>;
};

export type VoiceInputProviderId =
  | "azure-mai"
  | "azure-speech"
  | "elevenlabs"
  | "supergrok-subscription"
  | "codex-subscription"
  | "openai"
  | "azure-openai";

export type WorkspaceVoiceInputSettings = {
  enabled: boolean;
  preferredProvider?: VoiceInputProviderId | null | undefined;
  fallbackEnabled?: boolean | undefined;
};

export type UpdateWorkspaceSettingsRequest = {
  /** Independent model patches; null restores that model's default. */
  modelCompactionThresholds?: Record<string, number | null>;
  memoryEnabled?: boolean | undefined;
  memoryPromptMode?: "legacy_standing" | "retrieval_only" | undefined;
  /** null removes the workspace's own default so it follows its organization's. */
  sessionDefaults?: WorkspaceSessionDefaults | null | undefined;
  sessionToolDefaults?:
    | {
        mcpServerIds?: string[] | null;
        firstPartyMcpTools?: FirstPartyMcpToolName[] | null;
        inheritConnectedMcpServers?: boolean | null;
      }
    | undefined;
  voiceInput?: WorkspaceVoiceInputSettings | undefined;
  transcription?: WorkspaceTranscriptionPolicy | undefined;
  maxNestedAgentDepth?: number | null | undefined;
  codexCompactionDefault?: "remote_v2" | "portable" | undefined;
  /** @deprecated Accepted but ignored; chats always keep every earlier turn's tool output. */
  earlierTurnToolOutput?: "keep" | "clear" | null | undefined;
  agentHumanInputEnabled?: boolean | undefined;
  busySend?: "queue" | "steer" | undefined;
  codeSearchEnabled?: boolean | null | undefined;
  /**
   * Voice settings by realtime model id, for example
   * `{ "workspace-elevenlabs/eleven_realtime_v1_max": { voice: "<voice id>", language: "no" } }`.
   * Each listed model's settings are replaced; null removes that model's
   * settings; models not listed keep theirs.
   */
  realtimeVoice?: Record<string, RealtimeVoiceSettings | null> | undefined;
  /**
   * The voice model new voice conversations in this workspace start with
   * until the person picks one; null follows the organization again.
   */
  realtimeDefaultModel?: SessionRealtimeModel | null | undefined;
  slackReactionSummon?: WorkspaceSlackReactionSummonSettings | undefined;
  slackOrchestrationNotices?: WorkspaceSlackOrchestrationNoticeSettings | undefined;
  /** One of `listWorkspaceSandboxImages().images`, or null for the deployment image. */
  defaultSandboxImage?: string | null | undefined;
  /** Placement for new chats; null follows the deployment default. */
  defaultExecutionTarget?: WorkspaceDefaultExecutionTarget | null | undefined;
  /** Agent defaults for new sessions; null clears. Requires the admission switch. */
  sessionAgentDefaults?: WorkspaceAgentDefaults | null | undefined;
  /**
   * False blocks every model billed in Opengeni credits in this workspace,
   * including ones added later; true allows them again.
   */
  allowCreditModels?: boolean | undefined;
  [key: string]: unknown;
};

export type SetWorkspaceDefaultRigRequest = {
  rigId: string | null;
};

export type CreateWorkspaceRequest = {
  accountId?: string | undefined;
  name: string;
  slug?: string | undefined;
  externalSource?: string | undefined;
  externalId?: string | undefined;
  agentInstructions?: string | null | undefined;
};

export type EnsureWorkspaceRequest = {
  /**
   * Owning organization id. An organization API key may omit it and the
   * workspace is created in the key's own organization; every other caller
   * must send it.
   */
  accountId?: string | undefined;
  externalSource: string;
  externalId: string;
  name: string;
  slug?: string | undefined;
  agentInstructions?: string | null | undefined;
};

export type EnsureWorkspaceResponse = {
  workspace: Workspace;
  created: boolean;
};

export type UpdateWorkspaceRequest = {
  name?: string | undefined;
  slug?: string | null | undefined;
  agentInstructions?: string | null | undefined;
};

/**
 * Legacy organization API key access tier, derived by the server from the key's
 * permissions: `full` can provision shared workspaces, external members, and
 * `asUser` sessions (user requests additionally need live membership);
 * `read` only inventories shared workspaces and reads their sessions, events,
 * and files. `developer_setup` configures shared workspaces and budgets without
 * API-key management or credential delegation; its default expiry is 24 hours.
 * Organization-key scope excludes Personal workspaces and bypasses neither
 * session visibility nor the explicit `secrets:read` permission requirement.
 */
export type OrganizationApiKeyAccess = "full" | "read" | "developer_setup";

/** Informational preset label; the server recomputes it from explicit permissions. */
export type OrganizationAccessPreset = "read_only" | "full" | "custom";

/** Organization-key scope always excludes Personal workspaces. */
export type OrganizationWorkspaceScope =
  | { kind: "all" }
  | {
      kind: "selected";
      /** Up to 500 unique shared-workspace IDs in the same organization. Empty reaches none. */
      workspaceIds: string[];
    };

export type OrganizationAccessPolicy = {
  preset: OrganizationAccessPreset;
  /** Exact grants, including `workspace:admin` individually; no implicit wildcard. */
  permissions: Permission[];
  workspaceScope: OrganizationWorkspaceScope;
};

export type OrganizationActor = "user" | "organization";

export type ApiKey = {
  id: string;
  accountId: string;
  workspaceId: string | null;
  name: string;
  description: string | null;
  prefix: string;
  permissions: Permission[];
  /** Organization keys only; omitted for workspace-scoped keys. */
  access?: OrganizationApiKeyAccess | undefined;
  policy?: OrganizationAccessPolicy | undefined;
  workspaceScope?: OrganizationWorkspaceScope | undefined;
  /** Legacy keys retain their historical workspace-admin wildcard. */
  permissionMode?: "legacy" | "explicit" | undefined;
  /** Organization keys: the service account that holds the key. */
  serviceAccount?:
    | { id: string; name: string; role: OrganizationServiceAccountRole }
    | null
    | undefined;
  expiresAt: string | null;
  revokedAt: string | null;
  lastUsedAt: string | null;
  createdAt: string;
  updatedAt: string;
};

export type CreateApiKeyRequest = {
  name: string;
  description?: string | undefined;
  permissions: Permission[];
  expiresAt?: string | undefined;
};

export type CreateApiKeyResponse = {
  apiKey: ApiKey;
  /** The full secret token — shown once at creation, never returned again. */
  token: string;
};

export type CreateOrganizationApiKeyRequest = {
  name: string;
  description?: string | undefined;
  expiresAt?: string | undefined;
  /** With no policy, omitted means legacy `full`. */
  access?: OrganizationApiKeyAccess | undefined;
  /** Optional creation alias for the developer_setup access tier. */
  preset?: "developer_setup" | undefined;
  /** Explicit grants and shared-workspace scope; do not combine with legacy access/preset. */
  policy?: OrganizationAccessPolicy | undefined;
  /** The service account that holds the key; omitted creates one named after the key. */
  serviceAccountId?: string | undefined;
};

/** The server requires at least one change. Omitted fields stay unchanged. */
export type UpdateOrganizationApiKeyRequest = {
  name?: string | undefined;
  description?: string | null | undefined;
  /** Replaces the policy and transitions a legacy key to explicit permission semantics. */
  policy?: OrganizationAccessPolicy | undefined;
};

export type ListApiKeysResponse = {
  apiKeys: ApiKey[];
};

// --- Service accounts ----------------------------------------------------------------------------

/** Up to admin, never owner. A member's keys never hold administrator permissions. */
export type OrganizationServiceAccountRole = "admin" | "member";

/** An organization identity with no person behind it; it holds organization API keys. */
export type OrganizationServiceAccount = {
  id: string;
  organizationId: string;
  name: string;
  description: string | null;
  role: OrganizationServiceAccountRole;
  /** Keys that are not revoked, including expired ones. */
  activeKeyCount: number;
  createdAt: string;
  updatedAt: string;
};

export type ListOrganizationServiceAccountsResponse = {
  serviceAccounts: OrganizationServiceAccount[];
};

export type CreateOrganizationServiceAccountRequest = {
  name: string;
  description?: string | undefined;
  /** Defaults to member. Only an organization administrator can choose admin. */
  role?: OrganizationServiceAccountRole | undefined;
};

/** The server requires at least one change. Making it a member narrows its keys. */
export type UpdateOrganizationServiceAccountRequest = {
  name?: string | undefined;
  description?: string | null | undefined;
  role?: OrganizationServiceAccountRole | undefined;
};

// --- Connected agents (organization MCP server) ------------------------------------------------

/** An outside agent a person connected to the organization MCP server. */
export type OrganizationMcpConnection = {
  id: string;
  /** The name the client registered with ("Claude Code"). */
  clientName: string;
  /** Where its sign-in returned to ("127.0.0.1:4567", "cursor.com"). */
  clientHost: string | null;
  /** Signed-in agents act as the person who connected them. */
  actor: "user";
  connectedBy: { subjectId: string; name: string };
  /** What it can do and where. The person's own live access still caps it. */
  policy: OrganizationAccessPolicy;
  /**
   * App data: "viewer" (the default) reads and writes like a viewer of each
   * app; "manager" manages it. Only the person, in a browser, sets manager.
   */
  appDataAccess?: "viewer" | "manager";
  /** The workspace its tools use when a call names none, or null. */
  defaultWorkspaceId?: string | null;
  createdAt: string;
  lastUsedAt: string | null;
  expiresAt: string;
  revokedAt: null;
  /**
   * Set when it connected automatically, through an issuer the organization
   * trusts (auto-connect). Its access is that issuer's, changed by an admin.
   */
  autoConnect?: { trustedIssuerId: string; issuerName: string } | null;
  /**
   * Listed agents: whether the caller can disconnect this one. Everyone
   * disconnects their own; owners and admins anyone's, except only an owner an
   * owner's.
   */
  canDisconnect?: boolean;
};

export type OrganizationMcpConnectionList = {
  connections: OrganizationMcpConnection[];
  /** Owners and admins see and can disconnect everyone's agents. */
  canManageAll: boolean;
};

export type UpdateOrganizationMcpConnectionRequest = {
  access?: OrganizationAccessPolicy;
  appDataAccess?: "viewer" | "manager";
  defaultWorkspaceId?: string | null;
};

// --- Personal API keys ---------------------------------------------------------------------------

/**
 * A key that acts as the person who created it: their live access in this
 * organization, capped by `access`. It stops working when they leave.
 */
export type PersonalApiKey = {
  id: string;
  organizationId: string;
  name: string;
  description: string | null;
  /** The first characters of the key, to recognize it. */
  prefix: string;
  access: OrganizationAccessPolicy;
  owner: { subjectId: string; name: string };
  expiresAt: string | null;
  lastUsedAt: string | null;
  createdAt: string;
  /**
   * Listed keys: whether the caller can revoke this one. Everyone revokes their
   * own; owners and admins anyone's, except only an owner an owner's.
   */
  canRevoke?: boolean;
};

export type ListPersonalApiKeysResponse = {
  apiKeys: PersonalApiKey[];
  /** Owners and admins see everyone's keys and can revoke them. */
  canManageAll: boolean;
};

export type CreatePersonalApiKeyRequest = {
  name: string;
  description?: string | undefined;
  access: OrganizationAccessPolicy;
  /** Omitted means the key never expires. */
  expiresAt?: string | undefined;
};

export type CreatePersonalApiKeyResponse = {
  apiKey: PersonalApiKey;
  /** The full secret token, shown once at creation. */
  token: string;
};

/** A pending agent sign-in, as the web app's sign-in page shows it. */
export type McpConnectionRequest = {
  client: { name: string; host: string | null };
  person: { name: string | null };
  organizations: Array<{
    id: string;
    name: string;
    workspaces: Array<{ id: string; name: string; personal: boolean }>;
    /** Everything the person can do there; the most an agent can get. */
    grantable: Permission[];
  }>;
  defaultOrganizationId: string | null;
};

export type McpConnectionDecision =
  | { decision: "deny" }
  | {
      decision: "approve";
      organizationId: string;
      access: OrganizationAccessPolicy;
    };

// --- Inbox ---------------------------------------------------------------------------------------

/** Why an inbox item waits on the person. */
export type InboxItemKind = "question" | "approval" | "goal_paused" | "notification" | "reply";

/**
 * One thing that waits on the person: a question, an approval, a goal the agent
 * paused on them, or an agent's notification. It leaves the inbox when it is
 * answered, resolved, withdrawn or dismissed; it stays in the session's timeline.
 */
export type InboxItem = {
  id: string;
  workspaceId: string;
  sessionId: string;
  sessionTitle: string | null;
  kind: InboxItemKind;
  /** The question or approval id, or the notification key. */
  sourceKey: string;
  title: string;
  /** A notification's subtitle; empty otherwise. */
  subtitle: string;
  /** Plain text, or for a notification its message (paragraphs, "- " bullets, **bold**, `code`, links). */
  body: string;
  /** A notification's label/value facts (at most four); empty otherwise. */
  facts: InboxItemFact[];
  /** A notification's link outside the session, or null. */
  link: InboxItemLink | null;
  /**
   * The session event that opened or last updated the item: open the session
   * at this point. Null for items from before this was recorded.
   */
  eventSequence: number | null;
  /** One-tap answers for a single short choice question; empty otherwise. */
  choices: InboxItemChoice[];
  /**
   * An approval whose tool's MCP server asks the person a question in the
   * middle of the call: the title is then the server's question. A `confirm`
   * is answered with Allow or Deny (send `elicitationRound: round` with the
   * approval); a `form` is answered in the session, where the approval card
   * shows its fields. Null or absent otherwise.
   */
  serverQuestion?: InboxItemServerQuestion | null;
  urgency: "normal" | "time_sensitive";
  status: "open" | "resolved" | "withdrawn" | "dismissed";
  /** True while the person has not seen the item's current content. */
  unread: boolean;
  snoozedUntil: string | null;
  createdAt: string;
  updatedAt: string;
  resolvedAt: string | null;
  /** Another workspace member whose agent sent this notification; null for the person's own. */
  sender?: InboxItemSender | null;
  /**
   * Whether the person can open the session the item came from. False for
   * another member's private session: show no session link then.
   */
  sessionAvailable?: boolean;
  /**
   * Whether the item waits on the person: a question, an approval, a paused
   * goal, or a connection card the agent waits on. Absent from older servers;
   * `inboxEntryNeedsYou(item)` gives the same answer.
   */
  needsYou?: boolean;
  /**
   * For a note from a schedule: the notes it replaced. Each run's note
   * replaces the previous runs' (only the current one stays open, counts and
   * alerts the phone); the earlier ones stay in their chats and are listed
   * here. Null or absent otherwise.
   */
  thread?: InboxItemThread | null;
};

/** The earlier notes a schedule's current note replaced, newest first (at most 20). */
export type InboxItemThread = {
  /** The schedule the notes come from, as `schedule:<task id>`. */
  key: string;
  /**
   * How many notes the thread replaced in all, up to 1000 (1000 means 1000
   * or more). Every open note of the thread carries the same total: count
   * it once per thread.
   */
  earlierCount: number;
  earlier: Array<{
    id: string;
    title: string;
    subtitle: string;
    sessionId: string | null;
    eventSequence: number | null;
    createdAt: string;
  }>;
};

/** The member an agent notified the person for. */
export type InboxItemSender = { subjectId: string; label: string };

/** A short label and value an agent attached to a notification. */
export type InboxItemFact = { label: string; value: string };

/** A place outside the session an agent's notification points to. */
export type InboxItemLink = { url: string; label: string };

/**
 * A notice about something other than a chat, such as a subscription account
 * that needs signing in again: shaped like a notification item, with no
 * session and always a link (an address in the web app). Mark it seen or
 * dismiss it like an item.
 */
export type InboxNotice = Omit<InboxItem, "sessionId" | "kind" | "link"> & {
  sessionId: null;
  kind: "notification";
  link: InboxItemLink;
};

/** An item from a chat, or a notice about something else. */
export type InboxEntry = InboxItem | InboxNotice;

/** An option of the question behind an inbox item, answerable in one tap. */
export type InboxItemChoice = { id: string; label: string };

/**
 * The MCP server asking about an approval in the inbox, how the person
 * answers (`confirm` has nothing to fill in, `form` has fields) and which of
 * the call's questions it is: send `round` back as `elicitationRound`.
 */
export type InboxItemServerQuestion = {
  server: string;
  kind: "confirm" | "form";
  round: number;
};

export type ListInboxResponse = {
  items: InboxItem[];
  /**
   * Open notices about something other than a chat, newest first. Not
   * counted in `needsYouCount` or `unreadCount`.
   */
  notices?: InboxNotice[];
  /** Organization billing notices for the recipient; not workspace inbox items. */
  billingNotifications?: BillingCreditNotification[];
  /** Open, unsnoozed items that need the person (questions, approvals, paused goals). */
  needsYouCount: number;
  /** Open, unsnoozed, unread items of any kind. */
  unreadCount: number;
  /**
   * What the open, unsnoozed items and notices ask of the person, counted by
   * `inboxAttention`: `needsYou` waits on them (read or not), `updates` are
   * unread notes, replies and notices. Billing notices are not counted.
   * Absent from older servers.
   */
  attention?: { needsYou: number; updates: number };
};

/** The person's own attention on an item; answering happens in the session. */
export type UpdateInboxItemInput = {
  seen?: true;
  /** ISO time to hide the item until, or null to unsnooze. */
  snoozedUntil?: string | null;
  dismissed?: true;
};

/**
 * What agents may do in the person's inbox: tidy notifications (from their own
 * sessions, or any agent's), or `full_access` to see every open item and
 * snooze or dismiss it. Agents never answer or approve for the person.
 */
export type InboxTidyPolicy = "own_sessions" | "any_agent" | "full_access";

export type InboxSettings = {
  tidyPolicy: InboxTidyPolicy;
  /**
   * Goals an agent paused in the person's own sessions reach the inbox. Off by
   * default. Always present in responses; leave it out of an update to keep it.
   */
  pausedGoals?: boolean;
  /**
   * Keep each session's latest reply in the inbox until the person clears it.
   * Off by default. Always present in responses; leave it out to keep it.
   */
  replies?: boolean;
  /**
   * Alert the phone for the agent's questions and approvals as time-sensitive,
   * so they break through Focus on iPhone. Off by default. Always present in
   * responses; leave it out to keep it.
   */
  timeSensitiveNeedsYou?: boolean;
};

/**
 * The signed-in person's mute on one session. Muted replies neither reach the
 * inbox nor alert the phone; the agent's notifications, questions and
 * approvals still do. `scope` is "schedule" when the session is a run of a
 * schedule that starts a new session per run: the mute then covers every run
 * of that schedule. Older servers omit it.
 */
export type SessionInboxMute = {
  repliesMuted: boolean;
  scope?: "session" | "schedule";
};

/**
 * Whether other members' agents may notify the signed-in person in one
 * workspace. Each person decides for themselves; off by default.
 */
export type MemberNotificationsSetting = {
  allowOthers: boolean;
};

// --- Excel workbooks connected by an Office add-in -------------------------------------------

/** A short-lived ticket that lets one add-in socket connect a workbook to a workspace. */
export type OfficeWorkbookTicket = {
  ticket: string;
  expiresAt: string;
  /** The socket's path on the Opengeni API, such as "/v1/office/workbooks/live". */
  path: string;
  /** The socket's full URL on the deployment's public API, when it has one. */
  url?: string;
  /** The WebSocket subprotocol the socket must offer. */
  protocol: string;
};

/** An open workbook the caller's agents in a workspace can reach with `excel_run`. */
export type OfficeWorkbook = {
  id: string;
  name: string;
  /** "Excel on the web", "Excel for Mac", "Excel for Windows"... */
  app: string;
  version: string | null;
  excelApi: string | null;
  connectedAt: string;
};

// --- Native app sign-in (authorization code + PKCE over the app's scheme) ----------------------

/** `office`: the Opengeni add-in for Excel, signed in from its task pane. */
export type NativeAppPlatform = "ios" | "android" | "macos" | "windows" | "linux" | "office";

export type NativeAppAuthorizeInput = {
  /**
   * Exactly `<registered scheme>://auth/callback`, or for the Office add-in the
   * deployment's own `<web origin>/office/auth-callback.html`.
   */
  redirectUri: string;
  /** Base64url SHA-256 of the app's code verifier. */
  codeChallenge: string;
  codeChallengeMethod: "S256";
  state?: string;
  platform: NativeAppPlatform;
  deviceName?: string;
};

/**
 * A sign-in for an app that can't receive a redirect (the Excel add-in on
 * desktop Office). The app shows `confirmationCode`, opens
 * `/native-sign-in?relay=<relayId>` in the person's browser, and polls with
 * its verifier until the browser approves.
 */
export type NativeAppRelayInput = {
  redirectUri: string;
  codeChallenge: string;
  codeChallengeMethod: "S256";
  platform: NativeAppPlatform;
  deviceName?: string;
};

export type NativeAppRelay = {
  relayId: string;
  /** Shown in the app; the person types it on the approval page. */
  confirmationCode: string;
  expiresAt: string;
};

/**
 * `approved` hands out the one-time code once (redeem it with
 * `exchangeNativeAppCode`); `gone` means expired, already taken or unknown.
 */
export type NativeAppRelayPoll =
  | { status: "pending" }
  | { status: "approved"; code: string }
  | { status: "refused" }
  | { status: "gone" };

export type NativeAppTokenInput = {
  code: string;
  codeVerifier: string;
  redirectUri: string;
};

export type NativeAppToken = {
  /** Sent as `Authorization: Bearer <accessToken>` (the client's `apiKey`). */
  accessToken: string;
  tokenType: "Bearer";
  expiresAt: string;
};

/**
 * What a signed-in app is pushed about, for sessions its person started:
 * `needs_input` (a question or an approval), `reply_ready` (a turn finished),
 * `failed` (a turn failed) and `agent` (the agent chose to notify).
 */
export type NativePushRule =
  | "needs_input"
  | "reply_ready"
  | "failed"
  | "agent"
  /** Agents working for this person may ring this phone (off unless the person turns it on). */
  | "call"
  /** Agents of other members of a shared workspace may ring it too; needs `call`. */
  | "call_members";

export type RegisterNativePushDeviceInput = {
  platform: NativeAppPlatform;
  /** The app's bundle identifier (iOS) or package name (Android). */
  appId: string;
  /** APNs environment of the build; FCM ignores it. */
  environment: "development" | "production";
  /** The APNs device token (hex) or FCM registration token. */
  token: string;
  rules: NativePushRule[];
  /** iOS PushKit token that agent calls ring; iOS keeps no call rules without it. */
  voipToken?: string | null;
};

/** This app credential's push registration. */
export type NativePushDevice = {
  platform: NativeAppPlatform;
  appId: string;
  environment: "development" | "production";
  token: string;
  rules: NativePushRule[];
  voipToken?: string | null;
  updatedAt: string;
};

/** Where an agent's call to a person stands. */
export type AgentCallState = "ringing" | "answered" | "declined" | "missed" | "cancelled";

/**
 * An agent ringing a person's phones (`call_user`). Only the person called can
 * read, answer or decline it. Answering opens the chat's voice call.
 */
export type AgentCall = {
  id: string;
  workspaceId: string;
  sessionId: string;
  /** Who the ring screen shows as calling. */
  callerLabel: string | null;
  /** Why the agent calls, in a few words. */
  reason: string;
  state: AgentCallState;
  ringUntil: string;
  createdAt: string;
  endedAt: string | null;
  /** Whether this phone (app credential) took the call; null when unknown. */
  answeredHere: boolean | null;
};

/**
 * Phones a product embedding Opengeni rings for agent calls itself, from the
 * `session.agentCall.ringing` webhook with its own push credentials. Agents
 * count them alongside the person's Opengeni app phones.
 */
export type AgentCallHostPhones = {
  /** How many of the person's phones the product rings for agents, 1..20. */
  phones: number;
  /** Whether agents working for other members of a shared workspace may ring them too. */
  teammates: boolean;
  updatedAt: string;
};

// --- Organization-wide session list (org API key or organization owner) -----------------------

export type ListOrganizationSessionsOptions = {
  /** Page size, 1..200; the server default is 50. */
  limit?: number | undefined;
  /** `nextCursor` from the previous page. */
  cursor?: string | undefined;
  /** Keep only sessions labelled with this exact end user. */
  scopeSubjectId?: string | undefined;
  /** Keep only sessions in this exact lifecycle state. */
  status?: SessionStatus | undefined;
  signal?: AbortSignal | undefined;
};

/**
 * One page of `GET /v1/organizations/:organizationId/sessions`. Rows come from
 * every shared workspace the caller may read, each carrying its
 * `workspaceId`; personal workspaces are never included and private sessions
 * stay invisible. A page may be shorter than `limit` while `nextCursor` is
 * still set, so follow `nextCursor` until it is null.
 */
export type OrganizationSessionListResponse = {
  sessions: Session[];
  nextCursor: string | null;
};

// A person (or API key) with access to a workspace. `subjectId` is
// `user:<betterAuthUserId>` or `api_key:<id>`; the People surface lists the
// `user:` subjects (api_key subjects belong to the API keys section).
export type WorkspaceMember = {
  subjectId: string;
  subjectLabel: string | null;
  role: string;
  permissions: Permission[];
  createdAt: string;
};

export type ListWorkspaceMembersResponse = {
  members: WorkspaceMember[];
};

export type WorkspaceMemberCandidate = {
  organizationMembershipId: string;
  subjectId: string;
  name: string | null;
  email: string | null;
  organizationRole: "owner" | "admin" | "member";
};

export type ListWorkspaceMemberCandidatesResponse = {
  members: WorkspaceMemberCandidate[];
};

export type AddWorkspaceMemberRequest = {
  organizationMembershipId: string;
  role?: string | undefined;
  permissions: Permission[];
};

export type UpdateWorkspaceMemberRequest = {
  role?: string | undefined;
  permissions: Permission[];
};

export type SlackUserLinkAccessRequestStatus =
  | "prepared"
  | "pending"
  | "completed"
  | "denied"
  | "cancelled"
  | "expired";

/** Token-free durable projection of one signed Slack identity-link intent. */
export type SlackUserLinkAccessRequest = {
  id: string;
  workspaceId: string;
  workspaceDisplayName: string | null;
  subjectLabel: string | null;
  status: SlackUserLinkAccessRequestStatus;
  version: number;
  expiresAt: string;
  requestedAt: string | null;
  decidedAt: string | null;
  completedAt: string | null;
  createdAt: string;
  updatedAt: string;
  /**
   * The Slack account this request links, shown to the person linking while
   * it is prepared so they see whose account it is, when Slack says who it is.
   */
  slackAccountLabel?: string | null | undefined;
  /**
   * Whether the person linking may link this Slack account now by confirming
   * it (`linkSlackUserAsOrganizationMember` with this request's `version`).
   * Preparing a request never links it.
   */
  canLink?: boolean | undefined;
  /**
   * @deprecated Use `canLink` and `slackAccountLabel`. Set when `canLink` is
   * true because the person is a member of the organization without access
   * to the workspace.
   */
  organizationMemberLink?: { slackAccountLabel: string | null } | null | undefined;
};

export type PrepareSlackUserLinkAccessRequest = {
  linkToken: string;
};

export type SlackUserLinkAccessMutationRequest = {
  expectedVersion: number;
  idempotencyKey: string;
};

export type ApproveSlackUserLinkAccessRequest = SlackUserLinkAccessMutationRequest & {
  role?: string | undefined;
  permissions: Permission[];
};

export type ListSlackUserLinkAccessRequestsResponse = {
  requests: SlackUserLinkAccessRequest[];
};

// --- Goals -------------------------------------------------------------------

export type SessionGoalStatus = "active" | "paused" | "completed";

export type SessionGoalCreatedBy = "api" | "agent" | "scheduled_task";

export type SessionGoalMutationPolicy =
  | "review_changes"
  | "preserve_intent"
  | "autonomous_adaptation";

export type SessionGoalChangeKind = "refinement" | "adaptation" | "replacement";

export type SessionGoalRevision = {
  id: string;
  accountId: string;
  workspaceId: string;
  sessionId: string;
  goalId: string;
  disposition: "applied" | "proposed" | "rejected";
  changeKind: SessionGoalChangeKind;
  baseObjectiveRevision: number;
  resultObjectiveRevision: number | null;
  text: string;
  successCriteria: string | null;
  rootConstraints: string[];
  mutationPolicy: SessionGoalMutationPolicy;
  rationale: string;
  actor: "agent" | "api" | "scheduled_task";
  actorTurnId: string | null;
  actorAttemptId: string | null;
  proposalId: string | null;
  rollbackOfRevisionId: string | null;
  createdAt: string;
};

export type ApplySessionGoalRevisionRequest = {
  expectedObjectiveRevision: number;
  rationale?: string | undefined;
};

export type ListSessionGoalRevisionsOptions = {
  limit?: number | undefined;
  before?: string | undefined;
};

export type ListSessionGoalRevisionsResponse = {
  revisions: SessionGoalRevision[];
  hasMore: boolean;
  nextCursor: string | null;
};

export type RejectSessionGoalRevisionRequest = {
  expectedObjectiveRevision: number;
  rationale: string;
};

export type RejectSessionGoalRevisionResponse = {
  revision: SessionGoalRevision;
  replay: boolean;
};

export type RollbackSessionGoalRevisionRequest = {
  expectedObjectiveRevision: number;
  rationale: string;
};

export type SessionGoalContinuationState =
  | "inactive"
  | "scheduled"
  | "running"
  | "blocked"
  | "invariant_broken";

export type SessionGoalContinuationReason =
  | "goal_inactive"
  | "wake_pending"
  | "continuation_pending"
  | "human_work_pending"
  | "goal_turn_running"
  | "human_turn_running"
  | "workstream_paused"
  | "approval_required"
  | "provider_backpressure"
  | "session_cancelled"
  | "system_work_pending"
  | "held_for_input"
  | "backoff_pending"
  | "compaction_failed"
  | "missing_obligation";

export type SessionGoalContinuation = {
  state: SessionGoalContinuationState;
  reason: SessionGoalContinuationReason;
  wakeRevision: number;
  observedRevision: number;
  nextAttemptAt: string | null;
  lastError: string | null;
  /** Agent-stated reason for a `wait_for_input` hold; null otherwise. */
  holdReason?: string | null | undefined;
};

export type SessionGoal = {
  id: string;
  accountId: string;
  workspaceId: string;
  sessionId: string;
  status: SessionGoalStatus;
  text: string;
  successCriteria: string | null;
  rootConstraints: string[];
  /** Optional for older-server/source compatibility; current servers always supply this projection. */
  reportRequirements?: SessionGoalReportRequirement[] | undefined;
  evidence: string | null;
  rationale: string | null;
  pausedReason: string | null;
  createdBy: SessionGoalCreatedBy;
  version: number;
  objectiveRevision: number;
  mutationPolicy: SessionGoalMutationPolicy;
  autoContinuations: number;
  noProgressStreak: number;
  maxAutoContinuations: number | null;
  metadata: Record<string, unknown>;
  /** Optional for source compatibility; the API always supplies this projection. */
  continuation?: SessionGoalContinuation | undefined;
  createdAt: string;
  updatedAt: string;
};

export type UpdateSessionGoalRequest =
  | {
      status: "paused" | "active";
      rationale?: string | undefined;
    }
  | {
      text: string;
      successCriteria?: string | null | undefined;
      rootConstraints?: string[] | undefined;
      mutationPolicy?: SessionGoalMutationPolicy | undefined;
      rationale: string;
      expectedObjectiveRevision: number;
    };

export type UpdateSessionRequest = {
  title?: string | undefined;
  /** Empty string clears the description. */
  description?: string | null | undefined;
  avatar?: SessionAvatar | null | undefined;
};

// --- Operator context controls (/clear, /compact) ----------------------------

/** Outcome of a manual /compact trigger. */
export type CompactSessionContextResult = {
  /** pending waits for the current safe boundary; completed ran while idle. */
  status: "pending" | "completed" | "noop";
  message: string;
};

// --- Turn queue --------------------------------------------------------------

export type EffectiveControlBlocker = {
  kind: "session" | "workspace";
  sessionId?: string | undefined;
  displayName: string;
  actor: string | null;
  reason: string | null;
  changedAt: string | null;
  revision: number;
};

export type EffectiveControlResumeOption = {
  scope: "selected" | "session" | "workspace";
  targetId?: string | undefined;
  selectedStateAfter: "active" | "paused";
  remainingPrimaryBlocker?: EffectiveControlBlocker | undefined;
  impactCopy: string;
};

export type EffectiveSessionControl = {
  state: "active" | "paused";
  controlVersion: number;
  controlEtag: string;
  directState: "active" | "paused";
  primaryBlocker: EffectiveControlBlocker | null;
  additionalBlockerCount: number;
  blockers: EffectiveControlBlocker[];
  resumeOptions: EffectiveControlResumeOption[];
  override: { rootSessionId: string; revision: number } | null;
  settlement: {
    state: "stopping";
    attemptCount: number;
    interruptionPendingCount: number;
    quiescencePendingCount: number;
  } | null;
  backgroundCommandSettlement?: { state: "stopping"; commandCount: number } | null | undefined;
};

export type SessionCommandReceipt = {
  id: string;
  action: string;
  operationKey: string;
  targetSessionId: string | null;
  targetTurnId: string | null;
  appliedControlRevision: number | null;
  appliedQueueVersion: number | null;
  appliedTurnVersion: number | null;
  appliedDraftRevision: number | null;
  createdAt: string;
};

export type SessionPromptRouting =
  | "accepted_for_execution"
  | "queued_for_execution"
  | "accepted_for_steering";

export type ComposerDraft = {
  revision: number;
  text: string;
  annotations?: DraftTimelineAnnotation[] | undefined;
  resources: ResourceRef[];
  model: string;
  reasoningEffort: ReasoningEffort;
  latencyMode: LatencyMode;
  /**
   * True when the draft has no model choice of its own: `model`,
   * `reasoningEffort` and `latencyMode` are then the chat's current settings
   * and follow every later change to them (for example by the agent). Send a
   * model with this draft only after the person picks one. Absent from
   * servers that predate it, which means false.
   */
  policyFollowsSession?: boolean | undefined;
  sourceTurnId: string | null;
  sourceTurnVersion: number | null;
  updatedAt: string | null;
};

export type NewSessionDraftOptions = {
  agentLearning?: import("@opengeni/contracts").AgentLearningOverrides | undefined;
  excludedMcpServerIds?: string[] | undefined;
  visibility?: SessionVisibility | undefined;
  sandboxBackend?: SandboxBackend | undefined;
  targetSandboxId?: string | undefined;
  workingDir?: string | undefined;
  rigId?: string | undefined;
  goal?: GoalSpec | undefined;
  firstPartyMcpPermissions?: Permission[] | undefined;
  firstPartyMcpTools?: FirstPartyMcpToolName[] | undefined;
  agent?: AgentConfigRequest | undefined;
};

export type NewSessionSelectionHistory = {
  /** Most-recently used project first. Null channelId is the Default project. */
  projects: Array<{
    channelId: string | null;
    /** Null means the managed sandbox was used most recently in this project. */
    targetSandboxId: string | null;
    /** Most-recently used machine in this project first. */
    machines: Array<{ sandboxId: string; workingDir: string | null }>;
  }>;
};

export type NewSessionDraft = {
  revision: number;
  text: string;
  resources: ResourceRef[];
  tools: ToolRef[];
  /** False inherits the workspace-default MCP policy; true preserves an explicit array. */
  toolsProvided: boolean;
  model: string;
  reasoningEffort: ReasoningEffort;
  latencyMode: LatencyMode;
  /**
   * True when the person chose this model policy; false follows the resolved
   * default for new chats. Absent from older servers.
   */
  modelProvided?: boolean | undefined;
  /** Absent on legacy drafts; null records an explicit Default-project selection. */
  selectedProjectChannelId?: string | null | undefined;
  options: NewSessionDraftOptions;
  selectionHistory: NewSessionSelectionHistory;
  /**
   * Read-only: the caller's own default placement for new chats ("Your default
   * machine") when usable now. A fresh form starts on it ahead of the
   * workspace default. Older servers omit it.
   */
  memberDefaultExecutionTarget?: WorkspaceDefaultExecutionTarget | null | undefined;
  updatedAt: string | null;
};

export type SessionQueueSnapshot = {
  version: number;
  effectiveControl: EffectiveSessionControl;
  /** Secret-safe personal MCP summaries frozen on the exact active turn. */
  activePersonalConnections: McpPersonalConnectionSummary[];
  /** The latest interrupted attempt has not yet durably proved physical quiescence. */
  stoppingPreviousAttempt: boolean;
  items: SessionTurn[];
  /** Canonical pending machine inputs. Events only invalidate this snapshot. */
  pendingInputs: SessionPendingInputPreview[];
  /** Exact next bounded input batch that will join an already-waiting prompt. */
  pendingInputAttachment: {
    turnId: string;
    inputIds: string[];
  } | null;
};

export type SessionPendingInputPreview = Pick<
  SessionSystemUpdate,
  "id" | "sessionId" | "kind" | "classification" | "sourceId" | "summary" | "createdAt"
>;

export type SystemUpdateClassification = "success" | "failure" | "action_required" | "info";

export type SessionSystemUpdateKind =
  | "scheduled_occurrence"
  | "goal_continuation"
  | "agent_message"
  | "agent_steer_instruction"
  | "session_wait_timeout"
  | "background_command_result"
  | "child_terminal_result"
  | "media_generation_result"
  | "child_requires_action"
  | "child_requires_action_resolved"
  | "child_paused"
  | "child_waiting_capacity"
  | "child_progress"
  | "secret_use_approval_decided"
  | "capability_setup_completed";

export type SessionSystemUpdateState =
  | "pending"
  | "delivered"
  | "cancelled"
  | "superseded"
  | "failed";

export type SessionSystemUpdatePayload =
  | {
      type: "session_wait_timeout";
      waitTurnId: string;
      deadlineAt: string;
      reason: string;
      /** Present when a person's message was answered after the wait began. */
      answeredPerson?: { turnId: string; messageAt: string; finishedAt: string } | undefined;
      [key: string]: unknown;
    }
  | {
      type: "background_command_result";
      commandId: string;
      state: "exited" | "lost";
      exitCode: number | null;
      reason: string;
      outputLocator: {
        eventType: "sandbox.command.output.delta";
        commandId: string;
      };
      /** Bounded start and end of the output (absent for lost commands and older results). */
      output?: string | undefined;
      [key: string]: unknown;
    }
  | ({
      type: Exclude<SessionSystemUpdateKind, "session_wait_timeout" | "background_command_result">;
    } & Record<string, unknown>);

export type SessionSystemUpdate = {
  id: string;
  sessionId: string;
  kind: SessionSystemUpdateKind;
  classification: SystemUpdateClassification;
  sourceId: string;
  dedupeKey: string;
  summary: string;
  payload: SessionSystemUpdatePayload;
  lineage: Record<string, unknown>;
  state: SessionSystemUpdateState;
  deliveredTurnId: string | null;
  deliveredHistoryItemId: string | null;
  deliveredAt: string | null;
  createdAt: string;
};

export type SessionRetryRequest = {
  clientEventId: string;
  failureEventId: string;
  model?: string;
  reasoningEffort?: ReasoningEffort;
  latencyMode?: LatencyMode;
};

export type SandboxRecoverySelection = {
  version: 1;
  sessionId: string;
  sandboxGroupId: string;
  leaseId: string;
  routeEpoch: number;
  authorityEpoch: number;
  leaseEpoch: number;
  workspaceGeneration: number;
  archiveGeneration: number;
  artifactId: string;
  revision: string;
  capturedAt: string;
};
/** The checkpoint automatic recovery restores, native or portable.
 * `artifactId` is null for a portable archive. */
export type SandboxCheckpointSelection = Omit<SandboxRecoverySelection, "artifactId"> & {
  artifactId: string | null;
};
export type SandboxRecoveryTarget = {
  sessionId: string;
  sandboxGroupId: string;
  leaseId: string;
  routeEpoch: number;
  authorityEpoch: number;
  leaseEpoch: number;
  workspaceGeneration: number;
  archiveGeneration: number | null;
  revision: string | null;
  restoreStatus: string;
  restoreCompletedAt: string | null;
};
export type SandboxRecoveryProjection = {
  version: 1;
  status: "unsupported" | "blocked" | "eligible" | "consent_accepted" | "restoring" | "restored";
  reason: string | null;
  /** The registered native checkpoint a person can consent to restore, and for
   * an automatic Retry its checkpoint when that one is native. */
  checkpoint: SandboxRecoverySelection | null;
  operationId: string | null;
  target?: SandboxRecoveryTarget;
  retryAvailable?: boolean;
  freshWorkspaceAvailable?: boolean;
  groupSessionCount?: number;
  automaticAvailable?: boolean;
  /** What an automatic Retry does: restore `automaticCheckpoint`, or continue
   * on a new empty workspace because no usable checkpoint survived the loss. */
  automaticLane?: "checkpoint" | "fresh_workspace";
  /** The checkpoint an automatic Retry restores (lane `checkpoint`), native or
   * portable. `checkpoint` is set as well only when it is native. */
  automaticCheckpoint?: SandboxCheckpointSelection;
  /** For a timed recovery wait: the earliest time a Retry or a new message can
   * let Opengeni decide again. Nothing proceeds by itself before then. */
  availableAt?: string;
};
export type SandboxRecoveryRequest =
  | {
      operationId: string;
      acceptHistoricalCheckpoint: true;
      selection: SandboxRecoverySelection;
    }
  | { operationId: string; action: "retry"; target: SandboxRecoveryTarget }
  | {
      operationId: string;
      action: "continue_fresh";
      acceptEmptyWorkspace: true;
      target: SandboxRecoveryTarget;
    };
export type SandboxRecoveryResponse = {
  outcome: "accepted" | "replayed";
  operationId: string;
  recovery: SandboxRecoveryProjection;
};

export type SessionRetryResponse = {
  outcome: "accepted" | "replayed";
  turnId: string;
  failureEventId: string;
};

export type SessionControlResponse = {
  receipt: SessionCommandReceipt;
  effectiveControl: EffectiveSessionControl;
  interruptionCount: number;
  wakeCount: number;
  cancelledSessionCount: number;
  cancelledTurnCount: number;
};

export type WorkspacePauseTimer = {
  id: string;
  action: "pause" | "resume";
  dueAt: string;
  pauseForSeconds: number | null;
};
export type WorkspacePauseTimerRequest = {
  action: "set" | "cancel";
  pauseInSeconds?: number | undefined;
  pauseForSeconds?: number | null | undefined;
  clientEventId: string;
  expectedRevision: number;
};

export type WorkspaceInferenceControlResponse = {
  receipt: SessionCommandReceipt;
  state: "active" | "paused";
  revision: number;
  interruptionCount: number;
  wakeCount: number;
};

export type WorkspaceControlEvent = {
  id: string;
  workspaceId: string;
  /** Same monotonic value as revision; named sequence for SSE resume cursors. */
  sequence: number;
  revision: number;
  type: "workspace.control.changed";
  scope: "workspace" | "session";
  rootSessionId: string | null;
  action: "pause" | "resume" | "timer_set" | "timer_cancelled";
  automatic: boolean;
  reason: string | null;
  actor: string;
  occurredAt: string;
  truncation?: {
    truncated: true;
    surface:
      | "durable_control"
      | "database_guard"
      | "http_projection"
      | "nats_legacy_guard"
      | "sse_legacy_guard";
    deliveredBytes: number;
    fields: Array<{
      field: "reason" | "actor";
      originalBytes: number;
      deliveredBytes: number;
      omittedBytes: number;
    }>;
    fullEvidence: {
      available: false;
      reason: "not_retained";
    };
  } | null;
};

export type SessionQueueMutationResponse = {
  receipt: SessionCommandReceipt;
  snapshot: SessionQueueSnapshot;
  draft?: ComposerDraft;
};

export type MoveSessionQueueItemRequest = {
  clientEventId: string;
  expectedQueueVersion: number;
  beforeTurnId: string | null;
};

export type EditSessionQueueItemRequest = {
  clientEventId: string;
  expectedTurnVersion: number;
  expectedDraftRevision: number;
  replaceDraft: boolean;
};

export type SteerSessionQueueItemRequest = {
  clientEventId: string;
  expectedTurnVersion: number;
  controlEtag?: string;
  /**
   * Interrupt the running turn now instead of at its next model step. Also
   * turns an already-waiting Steer into an immediate one.
   */
  interrupt?: boolean;
  /**
   * Other waiting prompts to Steer with this one. All of them keep their
   * queue order and reach the agent together, with no extra interruption.
   * Prompts that already left the queue (this one included) or wait for a
   * personal machine's owner are skipped; a changed one refuses the command.
   */
  together?: Array<{ turnId: string; expectedTurnVersion: number }>;
};

export type DeleteSessionQueueItemRequest = {
  clientEventId: string;
  expectedTurnVersion: number;
  reason?: string;
};

export type SaveComposerDraftRequest = Omit<
  ComposerDraft,
  | "revision"
  | "sourceTurnId"
  | "sourceTurnVersion"
  | "updatedAt"
  | "policyFollowsSession"
  | "model"
  | "reasoningEffort"
  | "latencyMode"
> & {
  expectedRevision: number;
  /**
   * The person's pick in the composer. Omit all three to keep (or return)
   * the draft to the chat's own settings, so it follows later changes.
   */
  model?: string | undefined;
  reasoningEffort?: ReasoningEffort | undefined;
  latencyMode?: LatencyMode | undefined;
};

export type SubmitComposerDraftRequest = Omit<SaveComposerDraftRequest, "expectedRevision"> & {
  expectedDraftRevision: number;
  clientEventId: string;
  /**
   * `steer_or_send` lets the server steer while a turn runs (or is about to
   * start) and otherwise send; see `steerMessage`. `routing` in the
   * response says which it chose.
   */
  delivery: "send" | "steer" | "steer_or_send";
  controlEtag?: string;
  modelContext?: string;
  /** IANA time zone of the sender; see `UserMessageEventInput`. */
  timeZone?: string;
  /** Dictations this message was spoken as; see `UserMessageEventInput`. */
  dictationRecordingIds?: string[];
  mcpCredentialUpdates?: SessionMcpCredentialUpdateInput[];
  connectionAccounts?: McpConnectionAccountSelection[];
  personalResourceAttachment?: PersonalResourceAttachmentIntent;
};

export type SubmitComposerDraftResponse = {
  accepted: SessionEvent;
  turn: SessionTurn;
  draft: ComposerDraft;
  receipt: SessionCommandReceipt;
  routing: SessionPromptRouting;
  interruptionCount: number;
  /** As on `SteerMessageResult`. Older servers omit it. */
  waitsForMachineOwner?: boolean | undefined;
  replay: boolean;
};

export type SaveNewSessionDraftRequest = Omit<
  NewSessionDraft,
  "revision" | "selectionHistory" | "updatedAt" | "memberDefaultExecutionTarget"
> & {
  expectedRevision: number;
};

// --- Scheduled tasks: requests + runs ----------------------------------------

/** Input shape for agent config on create/update (server applies defaults). */
export type ScheduledTaskAgentConfigInput = {
  /**
   * The workspace agent each run's chat is with (an agent's "Starts when"):
   * it runs with that agent's Instructions, Memory and Can use. An
   * automation's own chat is started with the agent and replaced when the
   * agent changes; an existing chat must be one of the agent's. Older servers
   * ignore it.
   */
  agentId?: string | undefined;
  /**
   * Agent configuration frozen into the schedule and used by every run;
   * omitted runs follow the workspace's agent defaults.
   */
  agent?: AgentConfigRequest | undefined;
  /** @deprecated Integration Knowledge sync was removed; servers refuse this with 410. It goes in the next SDK major. */
  knowledgeSource?: Extract<ScheduledTaskAction, { kind: "knowledge_source_sync" }> | undefined;
  prompt: string;
  resources?: ResourceRef[] | undefined;
  /**
   * Connectors added on top of the workspace defaults when `toolPolicy` is
   * set; otherwise the exact list. Omit both on a schedule that starts its
   * own session to follow the workspace defaults at each run.
   */
  tools?: ToolRef[] | undefined;
  /** Follow the workspace's default connectors at each run, except the excluded ones. */
  toolPolicy?: ScheduledTaskToolPolicy | undefined;
  metadata?: Record<string, unknown> | undefined;
  slackBotConnectionId?: string | undefined;
  /** Slack channel a person chose for this task's bot posts; requires slackBotConnectionId. */
  slackBotChannelId?: string | undefined;
  model?: string | undefined;
  reasoningEffort?: ReasoningEffort | undefined;
  sandboxBackend?: SandboxBackend | undefined;
  /** Follow the workspace machine when creating each new run chat. */
  executionTarget?: "workspace_default" | undefined;
  machineTarget?: { targetSandboxId: string; workingDir?: string | undefined } | undefined;
  goal?: GoalSpec | undefined;
  executionClass?: "incident_telemetry" | undefined;
  incidentTelemetryPreflight?: IncidentTelemetryPreflightInput | undefined;
  maxNestedAgentDepth?: number | undefined;
  /**
   * Seconds a run's own turn may wait on a person (tool approval or structured
   * question, 60 s - 30 days) before the scheduler rejects the approval / skips
   * the question as a labelled system decision. Omitted: waits indefinitely.
   */
  approvalTimeoutSeconds?: number | undefined;
  /**
   * Whether each chat this task starts runs unattended: no person answers
   * during the run, so the agent is told to settle open choices itself and
   * report what is left for a person, and calls that need someone's approval
   * are refused instead of waiting. `true` or `false` is a fixed choice.
   * Omitted: unattended by default, unless `approvalTimeoutSeconds` is set;
   * the default ends when a person writes in the chat. A task that posts into
   * an existing chat follows that chat.
   */
  unattended?: boolean | undefined;
  bundledSkillIds?: BundledSkillId[] | undefined;
  /**
   * Remote MCP servers attached to each chat the task starts, as on session
   * create. Static headers are not stored: credentials come from the
   * workspace credential provider or `connectionRef`.
   */
  mcpServers?: ScheduledTaskMcpServer[] | undefined;
  /**
   * Memory, agent reach and inline Skills of each chat the task starts, as on
   * session create. Only a task that starts its own chats can carry them.
   */
  memoryScope?: SessionMemoryScope | undefined;
  agentAccess?: SessionAgentAccess | undefined;
  skills?: ScheduledTaskSkill[] | undefined;
  /**
   * Opengeni tools and permissions of each chat the task starts, as on
   * session create. Set once at creation (an update that names them is
   * refused); omitted, an agent's task keeps its own chat's selection and any
   * other task follows the defaults. Permissions must be held by the creating
   * credential. Only a task that starts its own chats can carry them.
   */
  firstPartyMcpTools?: FirstPartyMcpToolName[] | undefined;
  firstPartyMcpPermissions?: Permission[] | undefined;
};

export type CreateAgentScheduledTaskRequest = {
  agentLearning?: {
    scope: "workspace" | "personal";
    settings: import("./knowledge").AgentLearningOverrides;
  };
  name: string;
  schedule: ScheduledTaskScheduleSpec;
  /** Who can see it. Omitted: everyone in the workspace. */
  visibility?: SessionVisibility | undefined;
  action?: { kind: "agent_turn" } | undefined;
  runMode?: ScheduledTaskRunMode | undefined;
  targetSessionId?: string | null | undefined;
  /**
   * Connector accounts a person pins for a schedule that starts its own
   * session (never an existing-chat schedule, never an agent).
   */
  pinnedAccounts?: McpConnectionAccountSelection[] | undefined;
  /** Skip an occurrence instead of running without an unusable pinned account. */
  pinnedAccountsRequired?: boolean | undefined;
  overlapPolicy?: ScheduledTaskOverlapPolicy | undefined;
  agentConfig: ScheduledTaskAgentConfigInput;
  /** Event triggers and the event run policy. Use schedule `{ type: "manual" }` for an event-only automation. */
  events?: ScheduledTaskEventsInput | undefined;
  status?: ScheduledTaskStatus | undefined;
  /**
   * Sandbox Environment each run binds to; its active version is resolved per
   * fire. Omit to resolve it once at create: the workspace default (none for a
   * Connected Machine task), or the target session's own environment for an
   * existing-session task. `null` means none.
   */
  rigId?: string | null | undefined;
  /** Vault narrowing for every run; omission adds none. */
  vaultPolicy?: VaultPolicy | undefined;
  metadata?: Record<string, unknown> | undefined;
  /**
   * Lock the task to its creator: only the same key or signed service
   * identity can later change, run, resume or delete it, and no agent can.
   * A workspace admin can still pause it. Set once at creation.
   */
  creatorLocked?: boolean | undefined;
  /**
   * `workspace` makes a schedule nobody owns: its runs use only workspace
   * connections and secrets and can't notify anyone, and anyone who can
   * manage automations may change it. Omitted or `creator`: the person who
   * saves it owns it. Only a signed-in person (or a key or service) may
   * choose it. Set once at creation.
   */
  runAs?: ScheduledTaskRunAs | undefined;
};

/** @deprecated Integration Knowledge sync was removed; servers refuse this with 410. It goes in the next SDK major. */
export type CreateKnowledgeSourceSyncScheduledTaskRequest = {
  name: string;
  schedule: ScheduledTaskScheduleSpec;
  action: Extract<ScheduledTaskAction, { kind: "knowledge_source_sync" }>;
  overlapPolicy?: "skip" | "buffer_one" | undefined;
  status?: ScheduledTaskStatus | undefined;
  metadata?: Record<string, unknown> | undefined;
};

/** Send a scheduled message using the destination chat’s current execution settings. */
export type CreateSessionScheduledTaskRequest = {
  name: string;
  schedule: ScheduledTaskScheduleSpec;
  prompt: string;
  targetSessionId: string;
  /** A schedule posting into an Only me chat is always Only me. */
  visibility?: SessionVisibility | undefined;
  runMode?: "existing_session" | undefined;
  overlapPolicy?: ScheduledTaskOverlapPolicy | undefined;
  status?: ScheduledTaskStatus | undefined;
  /** Event triggers that also post into the chat; `once` makes this a "wake me when". */
  events?: ScheduledTaskEventsInput | undefined;
  metadata?: Record<string, unknown> | undefined;
  /** Lock the task to its creator; see the agent-task request. */
  creatorLocked?: boolean | undefined;
  /** `workspace` makes a schedule nobody owns; see the agent-task request. */
  runAs?: ScheduledTaskRunAs | undefined;
};

export type CreateScheduledTaskRequest =
  | CreateSessionScheduledTaskRequest
  | CreateAgentScheduledTaskRequest
  | CreateKnowledgeSourceSyncScheduledTaskRequest;

export type UpdateScheduledTaskRequest = {
  expectedExecutionDigest?: string | undefined;
  adoptSessionSettings?: true | undefined;
  /** Lossless message edit. All omitted configuration is preserved. */
  prompt?: string | undefined;
  name?: string | undefined;
  schedule?: ScheduledTaskScheduleSpec | undefined;
  runMode?: ScheduledTaskRunMode | undefined;
  targetSessionId?: string | null | undefined;
  /** Change who can see it. Only the owner can; a schedule posting into an Only me chat stays Only me. */
  visibility?: SessionVisibility | undefined;
  /** Replace the person-pinned accounts; `[]` unpins every connector. Omitted keeps the pins. */
  pinnedAccounts?: McpConnectionAccountSelection[] | undefined;
  /** Skip occurrences instead of running without an unusable pinned account. */
  pinnedAccountsRequired?: boolean | undefined;
  overlapPolicy?: ScheduledTaskOverlapPolicy | undefined;
  action?: ScheduledTaskAction | undefined;
  agentConfig?: ScheduledTaskAgentConfigInput | undefined;
  /** Lossless model defaults patch; cannot be combined with agentConfig replacement.
   * Existing target/reusable sessions retain their own model and reasoning. */
  agentConfigPatch?:
    | {
        prompt?: string | undefined;
        model?: string | undefined;
        reasoningEffort?: ReasoningEffort | undefined;
        /** The agent each run's chat is with; null runs without one. */
        agentId?: string | null | undefined;
      }
    | undefined;
  status?: ScheduledTaskStatus | undefined;
  // The rig each run binds to (M3); active version resolved per fire.
  rigId?: string | null | undefined;
  /** Vault narrowing for every run. */
  vaultPolicy?: VaultPolicy | undefined;
  /** Replace the event triggers and event run policy; `{ triggers: [] }` removes every trigger. */
  events?: ScheduledTaskEventsInput | undefined;
  metadata?: Record<string, unknown> | undefined;
};

export type ScheduledTaskRunStatus = "queued" | "dispatched" | "succeeded" | "skipped" | "failed";

/** @deprecated Integration Knowledge sync was removed; current servers never return it. It goes in the next SDK major. */
export type KnowledgeSourceSyncRunSummary = {
  phase: "queued" | "inventory" | "transfer" | "index" | "checkpoint" | "completed" | "failed";
  scanned: number;
  imported: number;
  unchanged: number;
  skipped: number;
  failed: number;
  bytes: number;
  providerRequests: number;
  elapsedMs: number;
  indexed: number;
  aclPending: number;
  retryable: boolean;
  limitReached: "items" | "bytes" | "file_bytes" | "provider_requests" | "elapsed_time" | null;
  checkpointed: boolean;
  reconnectRequired: boolean;
  failures: Array<{
    externalObjectId: string;
    code:
      | "authority_changed"
      | "connection_reconnect_required"
      | "provider_unavailable"
      | "provider_rejected"
      | "provider_payload_invalid"
      | "content_unsupported"
      | "content_too_large"
      | "resource_limit"
      | "item_processing_failed"
      | "indexing_failed"
      | "internal_failure";
    retryable: boolean;
    message: string;
  }>;
};

export type ScheduledTaskTriggerType =
  | "scheduled"
  | "manual"
  | "initial"
  | "provider_event"
  | "retry"
  | "repair"
  | "event";

export type ScheduledTaskRun = {
  id: string;
  accountId: string;
  workspaceId: string;
  taskId: string;
  taskAuthorityRevision: number | null;
  taskExecutionDigest: string | null;
  status: ScheduledTaskRunStatus;
  triggerType: ScheduledTaskTriggerType;
  scheduledAt: string | null;
  firedAt: string;
  sessionId: string | null;
  triggerEventId: string | null;
  actionKind: "agent_turn" | "knowledge_source_sync" | "app_sync";
  knowledgeSyncRunId: string | null;
  knowledgeSummary: KnowledgeSourceSyncRunSummary | null;
  /** App data sync runs: what the run read and wrote. */
  syncSummary?:
    | {
        received: number;
        written: number;
        skipped: number;
        truncated: boolean;
        people: { total: number; failed: number } | null;
      }
    | null
    | undefined;
  completedAt: string | null;
  error: string | null;
  admissionDiagnostic?:
    | {
        version: 1;
        reason:
          | "selected_account_unavailable"
          | "owner_access_unavailable"
          | "ambiguous_account"
          | "parent_accounts_required"
          | "selection_unavailable";
        accounts: Array<{
          serverId: string;
          connectionId: string | null;
          reason:
            | "connector_unavailable"
            | "account_not_visible"
            | "account_inactive"
            | "account_mismatch"
            | "selection_unavailable";
        }>;
      }
    | null
    | undefined;
  /**
   * Pinned connector accounts this run could not use. The run went ahead
   * without those connectors; no other account was used in their place.
   */
  degradedAccounts?:
    | Array<{
        serverId: string;
        connectionId: string | null;
        reason:
          | "connector_unavailable"
          | "account_not_visible"
          | "account_inactive"
          | "account_mismatch"
          | "selection_unavailable"
          | "owner_access_unavailable";
      }>
    | undefined;
  /**
   * Why the scheduler refused this occurrence before running it; `error`
   * equals `reason`. `retryable: true` (status `skipped`): a later occurrence
   * runs once the condition clears. `retryable: false` (status `failed`):
   * every occurrence is refused until the task or a resource it names changes.
   */
  admissionRefusal?: ScheduledTaskAdmissionRefusal | null | undefined;
  /**
   * This dispatched run's own turn is waiting on a person (tool approval or
   * structured question) since `since`; `expiresAt` is when the task's
   * `approvalTimeoutSeconds` answers for it (null: waits indefinitely).
   */
  awaitingHuman?: ScheduledTaskRunAwaitingHuman | null | undefined;
  createdAt: string;
  updatedAt: string;
  /** Connectors this run could not use; projected only for a viewer who can act on the task. */
  accessFailures?: ScheduledTaskRunAccessFailure[] | undefined;
  /** Event runs only: the trigger and events that caused the run. */
  eventOccurrence?: ScheduledTaskRunEventOccurrence | null | undefined;
};

export type ScheduledTaskRunAwaitingHuman = {
  since: string;
  expiresAt: string | null;
};

export type ScheduledTaskAdmissionRefusal = {
  version: 1;
  reason:
    | "scheduled_authority_unavailable"
    | "machine_target_unavailable"
    | "machine_enrollment_inactive"
    | "variable_set_unavailable"
    | "rig_version_unavailable"
    | "scheduled_model_unavailable"
    | "insufficient_credits"
    | "monthly_model_cost_limit"
    | "monthly_agent_run_limit"
    | (string & {});
  retryable: boolean;
};

export type ScheduledTaskAccessFailureReason =
  | "missing_connection"
  | "expired"
  | "insufficient_scope"
  | "refresh_failed"
  | "personal_authority_unavailable"
  | "unsupported_auth"
  | "resource_scope_unavailable"
  | "designated_credential_unavailable"
  | "account_scope_fixed";

/** A connector a scheduled run's own turn could not use (a `tool.auth_needed` fact). */
export type ScheduledTaskRunAccessFailure = {
  serverId: string;
  name: string;
  providerDomain: string;
  reason: ScheduledTaskAccessFailureReason;
  count: number;
  firstOccurredAt: string;
};

/**
 * A schedule that needs its owner's attention: its latest run failed closed on
 * connector access (`runId`, `failures`), and/or a pinned connector account can
 * no longer be used (`unavailableAccounts`; runs continue without that
 * connector unless the schedule requires its pins; `runId` and `firedAt` are
 * null when only this applies).
 */
export type ScheduledTaskAccessAttention = {
  taskId: string;
  taskName: string;
  /** The task head this item was computed against; a new head is a new notice. */
  executionDigest: string;
  runId: string | null;
  firedAt: string | null;
  failures: ScheduledTaskRunAccessFailure[];
  unavailableAccounts: ScheduledTaskAccessConnector[];
  /** The latest run is waiting on a person (tool approval or question) right now. */
  awaitingHuman?: ScheduledTaskRunAwaitingHuman | null | undefined;
};

export type ListScheduledTaskAccessAttentionResponse = {
  tasks: ScheduledTaskAccessAttention[];
};

// --- Rigs ---------------------------------------------------------------------
// Workspace-scoped, versioned sandbox machine definitions. Versions are
// append-only and content-immutable; exactly one is active per rig.

export type RigCheck = {
  name: string;
  command: string;
};

export type RigProviderImageBuildStatus = "building" | "ready" | "failed" | "unsupported";

export type RigProviderImage = {
  backend: SandboxBackend;
  provider: string;
  status: RigProviderImageBuildStatus;
  contentHash: string;
  setupHash: string;
  sourceImage: string | null;
  buildRequestId: string;
  imageId: string | null;
  imageDigest: string | null;
  artifactId: string | null;
  providerBindingKeyHash: string | null;
  coldBootValidation?:
    | {
        version: 1;
        checkedAt: string;
      }
    | undefined;
  provenance: {
    kind: "rig_verification";
    targetKind: "change" | "version";
    targetId: string;
  };
  startedAt: string;
  finishedAt: string | null;
  error: {
    code: string;
    message: string;
    retryable: boolean;
  } | null;
};

export type RigVersion = {
  id: string;
  rigId: string;
  version: number;
  image: string | null;
  setupScript: string | null;
  checks: RigCheck[];
  credentialHooks: string[];
  changelog: string | null;
  providerImages: Partial<Record<SandboxBackend, RigProviderImage>>;
  createdBy: string | null;
  active: boolean;
  createdAt: string;
};

export type RigVerificationHealth = {
  checkHealth: "passing" | "failing" | "unknown";
  lastVerifiedAt: string | null;
};

/**
 * A project ("channel") organizing root sessions ("workstreams") by work type
 * in the rail. Pure organizational metadata, shared with the workspace or
 * Only me, like a chat.
 */
export type Channel = {
  id: string;
  accountId: string;
  workspaceId: string;
  name: string;
  description: string | null;
  /**
   * Shown to people instead of the folder icon, like a chat's avatar. Absent
   * from servers that predate project profiles.
   */
  avatar?: SessionAvatar | null | undefined;
  pinned: boolean;
  sortOrder: number;
  /**
   * Who sees it: the workspace, or only its owner ("private", Only me). An
   * Only me project holds only its owner's own Only me chats and Sites.
   * Absent from servers that predate project audiences, where every project
   * is shared.
   */
  visibility?: "private" | "workspace" | undefined;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
};

export type CreateChannelRequest = {
  name: string;
  description?: string;
  avatar?: SessionAvatar | null;
  /**
   * Omitted, a person's project is shared with the workspace and an agent's
   * follows its chat: Only me when made in an Only me chat.
   */
  visibility?: "private" | "workspace";
};

export type UpdateChannelRequest = {
  name?: string;
  description?: string | null;
  /** null clears it; omitted keeps it. */
  avatar?: SessionAvatar | null;
  pinned?: boolean;
  /**
   * "workspace" shares the owner's Only me project with the workspace. A
   * shared project cannot be made Only me; only its owner, signed in,
   * changes it.
   */
  visibility?: "workspace";
};

/** Complete workspace project order. It is replaced atomically after a drag. */
export type ReorderChannelsRequest = {
  channelIds: string[];
};

/** Re-files one session; null moves it back to the unfiled inbox. */
export type UpdateSessionChannelRequest = {
  channelId: string | null;
};

export type Rig = {
  id: string;
  accountId: string;
  workspaceId: string;
  scope: ResourceAuthorityScope;
  generation: number;
  status: "active" | "revoked";
  name: string;
  description: string | null;
  createdBy: string | null;
  activeVersion: RigVersion | null;
  activeVersionHealth?: RigVerificationHealth | null;
  versionCount: number;
  createdAt: string;
  updatedAt: string;
  /** Where it works; present only for organization rigs. */
  reach?: OrganizationComputeReach | null | undefined;
};

/**
 * Where an organization machine or rig works: always in the workspace it was
 * connected from or made in (`homeWorkspaceId`), plus every shared workspace
 * of the organization (`allowedWorkspaceIds: null`) or the listed ones, and
 * members' Personal workspaces when `allowPersonalWorkspaces` is on, and every
 * workspace the organization's product manages (including ones it creates
 * later) when `allowManagedWorkspaces` is on. Older servers omit that field.
 */
export type OrganizationComputeReach = {
  homeWorkspaceId: string;
  allowedWorkspaceIds: string[] | null;
  allowPersonalWorkspaces: boolean;
  allowManagedWorkspaces?: boolean | undefined;
};

/** PUT .../machines/:enrollmentId/reach and PUT .../rigs/:rigId/reach body:
 * an organization owner or admin changes where an organization machine or rig
 * works. The ids are the organization's shared workspaces.
 * `allowManagedWorkspaces` omitted keeps the current setting. */
export type UpdateOrganizationComputeReachRequest = {
  allowedWorkspaceIds: string[] | null;
  allowPersonalWorkspaces: boolean;
  allowManagedWorkspaces?: boolean | undefined;
};

export type OrganizationComputeReachResponse = {
  reach: OrganizationComputeReach;
};

/** An organization machine or rig, wherever it works: its name and where it
 * works. Machines carry the id of their sandbox, which machine pages open by. */
export type OrganizationComputeSummary = {
  id: string;
  name: string;
  sandboxId?: string | null | undefined;
  reach: OrganizationComputeReach;
};

/** GET .../organization-machines: every organization machine, wherever it
 * works, for organization owners and admins. `complete` is always true;
 * servers before migration 1272 could list only the ones that work in the
 * requested workspace and sent false. */
export type ListOrganizationMachinesResponse = {
  machines: OrganizationComputeSummary[];
  complete: boolean;
};

/** GET .../organization-rigs: every organization sandbox environment,
 * wherever it works, for organization owners and admins. `complete` as for
 * machines. */
export type ListOrganizationRigsResponse = {
  rigs: OrganizationComputeSummary[];
  complete: boolean;
};

export type RigChangeKind = "setup_append" | "definition_edit";

export type RigChangeStatus = "proposed" | "verifying" | "merged" | "rejected" | "failed";

export type RigCheckResult = {
  name: string;
  command: string;
  exitCode: number | null;
  output?: string | undefined;
};

export type RigChangeVerification = {
  startedAt?: string | undefined;
  finishedAt?: string | undefined;
  log?: string | undefined;
  platformCheckResults?: RigCheckResult[] | undefined;
  checkResults?: RigCheckResult[] | undefined;
  [key: string]: unknown;
};

export type RigChange = {
  id: string;
  rigId: string;
  baseVersionId: string | null;
  kind: RigChangeKind;
  payload: Record<string, unknown>;
  status: RigChangeStatus;
  proposedBy: string | null;
  verification: RigChangeVerification | null;
  resultVersionId: string | null;
  createdAt: string;
  updatedAt: string;
};

export type CreateRigRequest = {
  scope?: ResourceAuthorityScope;
  name: string;
  description?: string | undefined;
  image?: never;
  setupScript?: string | undefined;
  checks?: RigCheck[] | undefined;
  credentialHooks?: string[] | undefined;
};

export type UpdateRigRequest = {
  name?: string | undefined;
  description?: string | null | undefined;
};

export type RigSetupAppendPayload = {
  command: string;
  note?: string | undefined;
};

export type RigDefinitionEditPayload = {
  image?: never;
  setupScript?: string | null | undefined;
  checks?: RigCheck[] | undefined;
  credentialHooks?: string[] | undefined;
  changelog?: string | null | undefined;
};

export type ProposeRigChangeRequest =
  | { kind: "setup_append"; payload: RigSetupAppendPayload }
  | { kind: "definition_edit"; payload: RigDefinitionEditPayload };

// --- Files ---------------------------------------------------------------------

export type FileStatus = "pending_upload" | "ready" | "failed" | "expired" | "deleted";

export type FileListRequest = {
  scope?: "all" | "workspace" | "personal";
  limit?: number;
  cursor?: string;
};
export type FileListResponse = {
  files: FileAsset[];
  nextCursor: string | null;
};

/**
 * Who can open a file: only its owner ("private", Only me) or everyone in the
 * workspace, with one plain sentence saying so.
 */
export type FileAccess = {
  visibility: "private" | "workspace";
  whoCanOpen: string;
};

/** A long text pasted into the composer and sent as a file: its line count. */
export type PastedTextInfo = {
  lines: number;
};

/**
 * An app-shot: a screenshot of another app's window, sent from a desktop app,
 * with the window it shows and the text the window exposed. Stored with the
 * file once and never changed.
 */
export type AppShotCapture = {
  /** The app's name as the system shows it. */
  app: string;
  /** The app's stable identifier, where the system has one (macOS bundle id). */
  bundleId?: string | undefined;
  /** The window title; empty when the window has none. */
  title: string;
  /** ISO timestamp. */
  capturedAt: string;
  platform: "macos" | "windows" | "linux";
  /** Text read through accessibility, at most 32,000 characters. */
  text?: string | undefined;
  /** The window had more text than was kept. */
  textTruncated?: boolean | undefined;
  /** The window as the system identifies it. */
  window?: { processId: number; windowId: number } | undefined;
  /** The computer the window is on, when connected to this workspace. */
  computer?: { name: string; sandboxId?: string | undefined } | undefined;
  /**
   * A web browser window's page address (http or https) and, when the computer
   * is connected, the browser profiles connected from it (at most 10) by the
   * attached browser device id browser tools use.
   */
  browser?:
    | {
        url: string;
        profiles?: { deviceId: string; name: string }[] | undefined;
      }
    | undefined;
};

export type FileAsset = {
  /** "personal" is Only me: only its owner can open it. */
  scope?: "workspace" | "personal" | undefined;
  /** The person who alone can share the file or limit it to themselves. */
  ownerSubjectId?: string | null | undefined;
  /**
   * An Only me file's other workspaces of the organization where it also
   * works, besides the one that stores it and its owner's Personal workspace;
   * null for every workspace. Absent for workspace files.
   */
  reachWorkspaceIds?: string[] | null | undefined;
  id: string;
  workspaceId: string;
  status: FileStatus;
  filename: string;
  safeFilename: string;
  contentType: string;
  sizeBytes: number;
  sha256: string | null;
  bucket: string;
  objectKey: string;
  createdAt: string;
  updatedAt: string;
  /** Present on upload, publish and sharing results: who can open the file. */
  access?: FileAccess | undefined;
  /** A screenshot sent as an app-shot: the window it shows and what it said. */
  appShot?: AppShotCapture | undefined;
  /** A long text the person pasted, sent as a file: how many lines it had. */
  pastedText?: PastedTextInfo | undefined;
};

export type UpdateFileVisibilityRequest = {
  visibility: "private" | "workspace";
};
export type UpdateFileVisibilityResponse = { file: FileAsset };

/** Where an Only me file works besides its own workspace and its owner's Personal workspace. */
export type UpdateFileReachRequest = {
  /** The owner's other workspaces of this organization; null for all of them. */
  reachWorkspaceIds: string[] | null;
};
export type UpdateFileReachResponse = { file: FileAsset };

/** Mirrors the closed, provider-neutral retained-output contract. */
export const RETAINED_OUTPUT_DEFAULT_PAGE_BYTES = 256 * 1024;
export const RETAINED_OUTPUT_MAX_PAGE_BYTES = 1024 * 1024;
export const COMPUTER_SCREENSHOT_MAX_BYTES = 32 * 1024 * 1024;
export const GENERATED_IMAGE_MAX_BYTES = 64 * 1024 * 1024;
export const GENERATED_VIDEO_MAX_BYTES = 512 * 1024 * 1024;

export type RetainedOutputKind =
  | "tool_result"
  | "assistant_completion"
  | "internal_update"
  | "event_media"
  | "computer_screenshot"
  | "browser_screenshot"
  | "recording_audio"
  | "recording_frame"
  | "generated_image"
  | "generated_video"
  | "file";

export type RetainedOutputUnavailableReason =
  | "not_retained"
  | "pending"
  | "failed"
  | "expired"
  | "deleted"
  | "missing_storage"
  | "storage_write_failed"
  | "quota_exceeded"
  | "invalid_content"
  | "oversized"
  | "unsupported"
  /** The file exists but is Only me for someone else. */
  | "private";

export type RetainedArtifactReference = {
  available: true;
  artifactId: string;
  kind: RetainedOutputKind;
  contentType: string;
  originalBytes: number;
  sha256: string;
  retainedAt: string;
  dimensions?: { width: number; height: number } | undefined;
  retention:
    | { policy: "workspace_file"; expiresAt: null }
    | { policy: "session_screenshot"; expiresAt: string }
    /**
     * Kept with its chat (recording excerpts): until the chat is deleted, or
     * until `expiresAt` when the workspace keeps recording audio for N days.
     */
    | { policy: "session_media"; expiresAt: string | null };
  retrieval: {
    method: "GET";
    path: string;
    acceptRanges: "bytes";
    maxRangeBytes: number;
  };
};

export type RetainedArtifactUnavailable = {
  available: false;
  artifactId: string;
  reason: RetainedOutputUnavailableReason;
};

export type RetainedArtifactMetadata = RetainedArtifactReference | RetainedArtifactUnavailable;

export type GeneratedImageReceipt = {
  type: "generated_image";
  artifact: RetainedArtifactReference;
  sandboxPath: string;
};

export type VideoGenerationSourceMode =
  | "text"
  | "first_frame"
  | "first_and_last_frames"
  | "image_reference"
  | "video_reference";

export type VideoGenerationResolution = "480p" | "720p";

export type VideoGenerationAspectRatio =
  | "16:9"
  | "4:3"
  | "1:1"
  | "3:4"
  | "9:16"
  | "21:9"
  | "adaptive";

export type VideoGenerationModelCapability = {
  modelId: string;
  label: string;
  providerLabel: string;
  sourceModes: VideoGenerationSourceMode[];
  resolutions: VideoGenerationResolution[];
  aspectRatios: VideoGenerationAspectRatio[];
  duration: {
    minSeconds: number;
    maxSeconds: number;
    stepSeconds: number;
  };
  supportsAudio: boolean;
};

export type VideoGenerationCapabilities = {
  schemaVersion: 1;
  capabilityRevision: string;
  defaultModelId: string;
  models: VideoGenerationModelCapability[];
};

export type VideoGenerationPolicy = {
  schemaVersion: 1;
  revision: number;
  fundingSource: VideoGenerationFundingSource;
  enabledModelIds: string[];
  defaultModelId: string | null;
};

export type UpdateVideoGenerationPolicyRequest = {
  expectedRevision: number;
  fundingSource: VideoGenerationFundingSource;
  enabledModelIds: string[];
  defaultModelId: string | null;
};

export type VideoGenerationFundingSource =
  | "opengeni_credits"
  | "workspace_gateway"
  | "supergrok_subscription";

export type VideoGenerationFundingOption = {
  source: VideoGenerationFundingSource;
  label: string;
  description: string;
  available: boolean;
  unavailableReason: string | null;
  /** `region_restricted` when EU-only inference switched this source off. */
  unavailableCode?: FeatureUnavailableReason | undefined;
};

export type WorkspaceVideoGenerationSettings = {
  schemaVersion: 1;
  policy: VideoGenerationPolicy;
  fundingOptions: VideoGenerationFundingOption[];
  availableModels: VideoGenerationModelCapability[];
  capabilities: VideoGenerationCapabilities | null;
};

export type GeneratedVideoFacts = {
  durationSeconds: number;
  width: number;
  height: number;
  fps: number;
  hasAudio: boolean;
  videoCodec: "h264";
  audioCodec: "aac" | null;
};

export type GeneratedVideoReceipt = {
  type: "generated_video";
  schemaVersion: 1;
  operationId: string;
  artifact: RetainedArtifactReference;
  video: GeneratedVideoFacts;
  sandboxPath: string;
};

export type VideoGenerationTerminalFailureStatus =
  | "provider_failed"
  | "retention_failed"
  | "cancelled_before_submit"
  | "outcome_unknown";

export type MediaGenerationResult =
  | {
      type: "media_generation_result";
      schemaVersion: 1;
      status: "ready";
      operationId: string;
      receipt: GeneratedVideoReceipt;
    }
  | {
      type: "media_generation_result";
      schemaVersion: 1;
      status: VideoGenerationTerminalFailureStatus;
      operationId: string;
      boundedPublicReason: string;
    };

export type VideoGenerationPublicStatus =
  | "preparing"
  | "prepared"
  | "accepted"
  | "provider_started"
  | "retaining"
  | "completed"
  | VideoGenerationTerminalFailureStatus;

export type VideoGenerationOperationSummary = {
  schemaVersion: 1;
  operationId: string;
  modelId: string;
  status: VideoGenerationPublicStatus;
  createdAt: string;
  updatedAt: string;
  terminal: MediaGenerationResult | null;
};

/** Ephemeral source minted for native browser playback; never persist the URL. */
export type VideoArtifactPlaybackSource = {
  schemaVersion: 1;
  artifactId: string;
  url: string;
  expiresAt: string;
  contentType: "video/mp4";
  sizeBytes: number;
  sha256: string;
  acceptRanges: "bytes";
};

export type RetainedArtifactContentOptions = {
  /** One RFC-style bytes range, for example `bytes=1048576-2097151`. */
  range?: string | undefined;
  signal?: AbortSignal | undefined;
};

export type RetainedArtifactContent = {
  bytes: Uint8Array;
  status: 200 | 206;
  contentType: string;
  contentLength: number;
  contentRange: string | null;
  acceptRanges: "bytes";
};

export type RetainedArtifactDownloadOptions = {
  signal?: AbortSignal | undefined;
  /** Retry transient range failures; bounded to 0..3, default 2. */
  maxRetries?: number | undefined;
};

export type RetainedScreenshotDownloadOptions = RetainedArtifactDownloadOptions;

export type RetainedScreenshotDownload = {
  metadata: RetainedArtifactMetadata;
  /** Null when metadata truth says the screenshot is unavailable. */
  bytes: Uint8Array | null;
};

export type RetainedArtifactDownload = {
  artifact: RetainedArtifactReference;
  bytes: Uint8Array;
};

export type CreateFileUploadRequest = {
  scope?: "workspace" | "personal";
  filename: string;
  contentType: string;
  sizeBytes: number;
  sha256?: string | undefined;
  /** The upload is an app-shot (images only). */
  appShot?: AppShotCapture | undefined;
  /** The upload is a long pasted text (text files only), with its line count. */
  pastedText?: PastedTextInfo | undefined;
  /** The uploader can send the file in signed parts; a large file then gets
   * `parts` instead of one PUT and may exceed one PUT's storage limit. */
  multipart?: boolean | undefined;
};

/** One signed part PUT: the file's bytes from `offset` for `sizeBytes`. */
export type FileUploadPart = {
  partNumber: number;
  offset: number;
  sizeBytes: number;
  url: string;
  requiredHeaders: Record<string, string>;
};

export type CreateFileUploadResponse = {
  fileId: string;
  uploadId: string;
  /** Pre-signed PUT URL for the file bytes (direct to object storage). */
  putUrl: string;
  /** Headers that MUST be sent with the PUT for the signature to validate. */
  requiredHeaders: Record<string, string>;
  expiresAt: string;
  maxSizeBytes: number;
  /** With `multipart`, a large file's parts: PUT each byte range to its URL
   * (any part again after a failure), then complete the upload. */
  parts?: FileUploadPart[] | undefined;
  /** Who will be able to open the file once uploaded. */
  access?: FileAccess | undefined;
};

export type CompleteFileUploadResponse = {
  file: FileAsset;
};

export type FileDownloadUrlResponse = {
  url: string;
  expiresAt: string;
};

/** Where a {@link FileUploadSource} sends its bytes: the signed object-storage PUT. */
export type FileUploadTarget = {
  /** Pre-signed URL; it carries its own authority, so send no API credentials or cookies. */
  url: string;
  /** Headers the PUT must carry exactly (the signature covers them, content type included). */
  headers: Record<string, string>;
  /** Exact number of bytes the PUT must send. */
  sizeBytes: number;
  /** Aborted when the upload's deadline passes; stop the transfer then. */
  signal: AbortSignal;
};

/**
 * File bytes the caller sends itself, for example a native upload streamed
 * from disk with progress, so a long video never has to be held in memory.
 * The SDK still opens and completes the upload; `send` performs only the
 * signed PUT and reports its HTTP status.
 */
export type FileUploadSource = {
  /** Exact size of the bytes `send` will PUT. */
  sizeBytes: number;
  send(target: FileUploadTarget): Promise<{ status: number }>;
};

/** Bytes accepted by the `uploadFile` helper. */
export type FileUploadData = Blob | ArrayBuffer | Uint8Array | string | FileUploadSource;

export type UploadFileInput = {
  scope?: "workspace" | "personal";
  filename: string;
  contentType: string;
  data: FileUploadData;
  /**
   * Hex SHA-256 of the bytes. Computed from `data` when omitted, except for a
   * {@link FileUploadSource}, whose bytes the SDK never reads: without one the
   * server records the digest itself for files small enough to show the model inline.
   */
  sha256?: string | undefined;
  /** Optional deadline for the signed object-storage PUT. */
  timeoutMs?: number | undefined;
  /** Cancels the upload: the step in flight is aborted and the call rejects. */
  signal?: AbortSignal | undefined;
  /** The upload is an app-shot (images only): the window it shows and what it said. */
  appShot?: AppShotCapture | undefined;
  /** The upload is a long pasted text (text files only), with its line count. */
  pastedText?: PastedTextInfo | undefined;
};

// --- Documents -------------------------------------------------------------------

export type DocumentStatus = "queued" | "indexing" | "ready" | "failed";
export type KnowledgeSourceKind =
  | "manual_upload"
  | "meeting_transcript"
  | "repository"
  | "email"
  | "chat"
  | "document"
  | "web"
  | "other";
export type DocumentSearchMode = "hybrid" | "vector" | "keyword";

export type DocumentAuthorityKind = "organization" | "workspace" | "personal";

export type DocumentVisibility = "workspace" | "private";

export type DocumentCurationStatus = "none" | "pending" | "suggested" | "auto_filed" | "failed";

export type DocumentCuration = {
  suggestedBaseId: string | null;
  suggestedBaseName: string | null;
  confidence: number;
  reason: string | null;
  originalTitle: string | null;
  model: string | null;
};

export type DocumentBase = {
  id: string;
  workspaceId: string;
  name: string;
  description: string | null;
  createdAt: string;
  updatedAt: string;
};

export type Document = {
  id: string;
  workspaceId: string;
  baseId: string;
  fileId: string;
  status: DocumentStatus;
  title: string;
  parser: string;
  chunkCount: number;
  error: string | null;
  sourceKind: KnowledgeSourceKind;
  sourceUri: string | null;
  sourceExternalId: string | null;
  sourceTitle: string | null;
  sourceAuthor: string | null;
  sourceCreatedAt: string | null;
  sourceUpdatedAt: string | null;
  sourceVersion: string | null;
  aclTags: string[];
  authorityKind: DocumentAuthorityKind;
  authorityWorkspaceId: string | null;
  authoritySubjectId: string | null;
  authorityId?: string | null | undefined;
  visibility: DocumentVisibility;
  createdBy: string | null;
  agentAccess: boolean;
  summary: string | null;
  topics: string[];
  curationStatus: DocumentCurationStatus;
  curation: DocumentCuration | null;
  createdAt: string;
  updatedAt: string;
};

export type DocumentSearchResult = {
  chunkId: string;
  workspaceId: string;
  documentId: string;
  baseId: string;
  fileId: string;
  title: string;
  text: string;
  score: number;
  matchType: DocumentSearchMode;
  vectorScore: number | null;
  keywordScore: number | null;
  chunkIndex: number;
  metadata: Record<string, unknown>;
  sourceKind: KnowledgeSourceKind;
  sourceUri: string | null;
  sourceExternalId: string | null;
  sourceTitle: string | null;
  sourceAuthor: string | null;
  sourceCreatedAt: string | null;
  sourceUpdatedAt: string | null;
  sourceVersion: string | null;
  aclTags: string[];
  authorityKind: DocumentAuthorityKind;
  authorityWorkspaceId: string | null;
  authoritySubjectId: string | null;
};

export type CreateDocumentBaseRequest = {
  name: string;
  description?: string | undefined;
};

export type AddDocumentRequest = {
  fileId: string;
  title?: string | undefined;
  sourceKind?: KnowledgeSourceKind | undefined;
  sourceUri?: string | undefined;
  sourceExternalId?: string | undefined;
  sourceTitle?: string | undefined;
  sourceAuthor?: string | undefined;
  sourceCreatedAt?: string | undefined;
  sourceUpdatedAt?: string | undefined;
  sourceVersion?: string | undefined;
  aclTags?: string[] | undefined;
  authorityKind?: DocumentAuthorityKind | undefined;
  visibility?: DocumentVisibility | undefined;
  agentAccess?: boolean | undefined;
};

export type CreateKnowledgeDropRequest = {
  text?: string | undefined;
  fileId?: string | undefined;
  filename?: string | undefined;
  title?: string | undefined;
  authorityKind?: DocumentAuthorityKind | undefined;
  visibility?: DocumentVisibility | undefined;
  agentAccess?: boolean | undefined;
};

export type MoveDocumentRequest = {
  targetBaseId?: string | undefined;
};

export type DocumentAuthorityTuple = {
  kind: DocumentAuthorityKind;
  workspaceId: string | null;
  subjectId: string | null;
  authorityId: string | null;
};

export type ReclassifyDocumentAuthorityRequest = {
  operationId: string;
  expectedAuthority: DocumentAuthorityTuple;
  targetAuthorityKind: DocumentAuthorityKind;
};

export type DocumentAuthorityReclassification = {
  operationId: string;
  documentId: string;
  previousAuthority: DocumentAuthorityTuple;
  authority: DocumentAuthorityTuple;
  createdAt: string;
};

export type ListDocumentAuthorityReclassificationsOptions = {
  limit?: number | undefined;
  cursor?: string | undefined;
};

export type ListDocumentAuthorityReclassificationsResponse = {
  receipts: DocumentAuthorityReclassification[];
  hasMore: boolean;
  nextCursor: string | null;
};

export type RunDocumentDefaultCollectionBackfillRequest = {
  runId: string;
  operationId: string;
  batchSize?: number | undefined;
};

export type DocumentDefaultCollectionBackfill = {
  runId: string;
  operationId: string;
  status: "running" | "completed";
  lastWorkspaceId: string | null;
  processedCount: number;
  createdCount: number;
  adoptedCount: number;
  completedAt: string | null;
};

export type DocumentDefaultCollectionBackfillRunAudit = Omit<
  DocumentDefaultCollectionBackfill,
  "operationId"
> & {
  actorSubjectId: string;
  startedAt: string;
  updatedAt: string;
};

export type DocumentDefaultCollectionBackfillOperationAudit = {
  operationId: string;
  result: DocumentDefaultCollectionBackfill;
  createdAt: string;
};

export type DocumentDefaultCollectionBackfillReceiptAudit = {
  workspaceId: string;
  baseId: string;
  outcome: "created" | "adopted";
  createdAt: string;
};

export type ListDocumentDefaultCollectionBackfillRunsResponse = {
  runs: DocumentDefaultCollectionBackfillRunAudit[];
  hasMore: boolean;
  nextCursor: string | null;
};

export type DocumentDefaultCollectionBackfillAudit = {
  run: DocumentDefaultCollectionBackfillRunAudit;
  operations: DocumentDefaultCollectionBackfillOperationAudit[];
  receipts: DocumentDefaultCollectionBackfillReceiptAudit[];
  operationsHasMore: boolean;
  operationsNextCursor: string | null;
  receiptsHasMore: boolean;
  receiptsNextCursor: string | null;
};

export type GetDocumentDefaultCollectionBackfillAuditOptions = {
  limit?: number | undefined;
  operationCursor?: string | undefined;
  receiptCursor?: string | undefined;
};

export type OrganizationDocumentAuthorityReclassification = DocumentAuthorityReclassification & {
  actorSubjectId: string;
  requestWorkspaceId: string;
};

export type ListOrganizationDocumentAuthorityReclassificationsResponse = {
  receipts: OrganizationDocumentAuthorityReclassification[];
  hasMore: boolean;
  nextCursor: string | null;
};

export type DocumentSearchRequest = {
  query: string;
  baseIds?: string[] | undefined;
  mode?: DocumentSearchMode | undefined;
  sourceKinds?: KnowledgeSourceKind[] | undefined;
  authorityKinds?: DocumentAuthorityKind[] | undefined;
  aclTags?: string[] | undefined;
  limit?: number | undefined;
};

export type DocumentSearchResponse = {
  results: DocumentSearchResult[];
};

export type KnowledgeMemoryStatus =
  | "proposed"
  | "approved"
  | "rejected"
  | "active"
  | "superseded"
  | "archived";
export type KnowledgeMemoryKind =
  | "semantic"
  | "episodic"
  | "procedural"
  | "decision"
  | "preference";

export type KnowledgeSourceRef = {
  kind: "document_chunk" | "document" | "session_event" | "memory" | "external";
  id: string;
  uri?: string | undefined;
  title?: string | undefined;
  metadata?: Record<string, unknown> | undefined;
};

export type KnowledgeMemory = {
  id: string;
  workspaceId: string;
  status: KnowledgeMemoryStatus;
  kind: KnowledgeMemoryKind;
  scope: string;
  text: string;
  sourceRefs: KnowledgeSourceRef[];
  confidence: number;
  metadata: Record<string, unknown>;
  createdBySessionId: string | null;
  reviewedBy: string | null;
  reviewedAt: string | null;
  pinned: boolean;
  usageCount: number;
  lastUsedAt: string | null;
  supersedesId: string | null;
  supersededById: string | null;
  validFrom: string;
  validUntil: string | null;
  createdAt: string;
  updatedAt: string;
};

export type CreateKnowledgeMemoryRequest = {
  status?: KnowledgeMemoryStatus | undefined;
  kind?: KnowledgeMemoryKind | undefined;
  scope?: string | undefined;
  text: string;
  sourceRefs?: KnowledgeSourceRef[] | undefined;
  confidence?: number | undefined;
  metadata?: Record<string, unknown> | undefined;
  createdBySessionId?: string | undefined;
  pinned?: boolean | undefined;
  replacesId?: string | undefined;
};

export type UpdateKnowledgeMemoryRequest = {
  status?: KnowledgeMemoryStatus | undefined;
  kind?: KnowledgeMemoryKind | undefined;
  scope?: string | undefined;
  text?: string | undefined;
  sourceRefs?: KnowledgeSourceRef[] | undefined;
  confidence?: number | undefined;
  metadata?: Record<string, unknown> | undefined;
  reviewedBy?: string | undefined;
  pinned?: boolean | undefined;
};

export type KnowledgeMemorySearchRequest = {
  query?: string | undefined;
  status?: KnowledgeMemoryStatus | undefined;
  kind?: KnowledgeMemoryKind | undefined;
  scope?: string | undefined;
  limit?: number | undefined;
};

export type WorkspaceMemorySearchMode = "hybrid" | "vector" | "keyword";

export type WorkspaceMemorySearchRequest = {
  query: string;
  kind?: KnowledgeMemoryKind | undefined;
  limit?: number | undefined;
  mode?: WorkspaceMemorySearchMode | undefined;
};

export type WorkspaceMemorySearchResult = {
  memory: KnowledgeMemory;
  score: number;
  matchType: WorkspaceMemorySearchMode;
  vectorScore: number | null;
  keywordScore: number | null;
};

export type WorkspaceMemorySearchResponse = {
  results: WorkspaceMemorySearchResult[];
};

export type SkillArtifactFile = {
  path: string;
  content: string;
};

export type SkillArtifactDefinition = {
  name: string;
  description?: string | undefined;
  /** Omitted means workspace-wide; session_selected requires explicit session attachment. */
  activationMode?: "workspace_managed" | "session_selected" | undefined;
  files: SkillArtifactFile[];
};

export type SessionSkill = Omit<SkillArtifactDefinition, "activationMode">;
/** SKILL.md owns metadata; supplied legacy fields must exactly match it. */
export type SkillArtifactDefinitionInput = Omit<SkillArtifactDefinition, "name" | "description"> & {
  name?: string | undefined;
  description?: string | undefined;
};
export type SessionSkillInput = Omit<SkillArtifactDefinitionInput, "activationMode">;

// --- Capabilities ---------------------------------------------------------------

export type CapabilityKind = "mcp" | "api" | "skill" | "plugin";

export type CapabilitySource =
  | "built_in"
  | "library"
  | "configured"
  | "public_registry"
  | "registry"
  | "manual";

export type CapabilityInstallationStatus = "active" | "disabled";

export type CapabilityCatalogAuthKind = "oauth2" | "api_key" | "none" | "unknown";

export type CapabilityCatalogTier = "verified" | "community";

export type CapabilityLifecycleStatus =
  | "available"
  | "installed"
  | "connected"
  | "ready"
  | "needs_attention"
  | "unavailable"
  | "managed";

export type CapabilityReadiness = "ready" | "setup_required" | "attention" | "unavailable";

export type CapabilityAction =
  | "install"
  | "connect"
  | "configure"
  | "update"
  | "repair"
  | "disconnect"
  | "uninstall"
  | "inspect";

export type CapabilityLifecycle = {
  status: CapabilityLifecycleStatus;
  readiness: CapabilityReadiness;
  detail: string | null;
  managedBy: "deployment" | "platform" | "workspace" | "organization" | null;
};

export type CapabilityRuntime = {
  available: boolean;
  mcpServerId?: string | undefined;
  transport?: string | undefined;
  notes: string | null;
  /** Secret-safe server-derived registry exposure state. */
  catalogTrust?:
    | {
        state: "trusted" | "legacy_active" | "unverified";
        reason:
          | "trusted_source"
          | "verified_probe"
          | "active_installation_compatibility"
          | "missing_verification";
      }
    | undefined;
  /**
   * Present when connecting needs an operator-registered OAuth client because
   * the provider refuses self-registration; `configured` is whether this
   * deployment has one. Connector surfaces offer the row only when true.
   */
  operatorOAuthClient?: { configured: boolean } | undefined;
};

export type CapabilityCatalogItem = {
  id: string;
  accountId?: string | undefined;
  workspaceId?: string | undefined;
  kind: CapabilityKind;
  source: CapabilitySource;
  name: string;
  description: string | null;
  category: string;
  tags: string[];
  homepageUrl: string | null;
  endpointUrl: string | null;
  installUrl: string | null;
  authModel: string | null;
  providerDomain: string | null;
  surfaceType: string | null;
  transport: string | null;
  mcpUrl: string | null;
  authKind: CapabilityCatalogAuthKind | null;
  credentialFacts: Record<string, unknown>[];
  tier: CapabilityCatalogTier | null;
  provenance: string | null;
  logoAssetPath: string | null;
  importBatchId: string | null;
  stale: boolean;
  staleAt: string | null;
  tools: ToolRef[];
  runtime: CapabilityRuntime;
  lifecycle: CapabilityLifecycle;
  actions: CapabilityAction[];
  /** @deprecated Use lifecycle and actions. */
  enabled: boolean;
  /** @deprecated Use lifecycle.detail. */
  enabledReason: string | null;
  /** The connection backing this enabled installation, or null when none is involved. */
  connectionRef: {
    connectionId?: string | undefined;
    accountSelection?: "all_eligible" | undefined;
    authoritySource?: "host" | undefined;
    providerDomain: string;
    kind: string;
    subjectScope?: "subject" | "workspace" | undefined;
  } | null;
  metadata: Record<string, unknown>;
  createdAt?: string | undefined;
  updatedAt?: string | undefined;
  /**
   * Whether the viewer may remove this custom MCP server from the workspace
   * (`removeCapabilityInstallation` on the client): integration admins
   * remove any, a member only one they turned on, while it is on. One that
   * is not on, such as a server that never connected, is deleted by
   * integration admins (`deleteCustomMcpServer`). Older servers omit it.
   */
  canRemove?: boolean | undefined;
};

export type CapabilityInstallation = {
  id: string;
  accountId: string;
  workspaceId: string;
  capabilityId: string;
  kind: CapabilityKind;
  status: CapabilityInstallationStatus;
  config: Record<string, unknown>;
  metadata: Record<string, unknown>;
  enabledAt: string;
  updatedAt: string;
};

export type RemoveCapabilityInstallationResponse = {
  /** The installation that was removed. */
  removed: CapabilityInstallation;
};

export type CapabilityCatalogResponse = {
  items: CapabilityCatalogItem[];
  installations: CapabilityInstallation[];
  /**
   * Who the organization lets turn integrations on: members (the default) or
   * only integration admins. Older servers omit it; treat that as members.
   */
  memberIntegrationSetup?: "members" | "admins" | undefined;
};

export type CreateCapabilityCatalogItemRequest = {
  id?: string | undefined;
  kind: "mcp";
  source?: CapabilitySource | undefined;
  name: string;
  description?: string | undefined;
  category?: string | undefined;
  tags?: string[] | undefined;
  homepageUrl?: string | undefined;
  endpointUrl?: string | undefined;
  installUrl?: string | undefined;
  authModel?: string | undefined;
  metadata?: Record<string, unknown> | undefined;
  /** The catalog entry whose Connect card asked for this connection's inputs. */
  connectFor?: string | undefined;
  /** With `connectFor`: the values the person entered on that card, by input id. */
  connectInputs?: Record<string, string> | undefined;
};

export type EnableCapabilityRequest = {
  onlyIfUninstalled?: boolean | undefined;
  config?: Record<string, unknown> | undefined;
  metadata?: Record<string, unknown> | undefined;
  connectionRef?: McpServerConnectionRef | undefined;
  /**
   * Credential headers for remote MCP capabilities. Write-only: encrypted at
   * rest, injected only into the runtime MCP client, never returned by the
   * API (responses expose header names only).
   */
  headers?: Record<string, string> | undefined;
};

export type DiscoverMcpCapabilitiesResponse = {
  items: CapabilityCatalogItem[];
  source: "official_mcp_registry";
  sourceUrl: string;
};

export type SkillImportSource = "github" | "skills_sh";

export type SkillInstallationSource = "library" | "github" | "skills_sh";

export type PreviewSkillImportRequest = {
  url: string;
};

export type SkillImportFileSummary = {
  path: string;
  byteSize: number;
  contentSha256: string;
};

export type SkillImportPreview = {
  markdown?: string;
  source: SkillImportSource;
  sourceUrl: string;
  repositoryUrl: string;
  owner: string;
  repository: string;
  sourcePath: string;
  sourceCommit: string;
  name: string;
  description: string;
  contentSha256: string;
  totalBytes: number;
  files: SkillImportFileSummary[];
  warnings: string[];
  installed: boolean;
  installationVersion: number | null;
};

export type InstallSkillRequest = {
  url: string;
  expectedSourceCommit: string;
  expectedContentSha256: string;
  expectedInstallationVersion?: number | undefined;
};

export type InstallLibrarySkillRequest = {
  expectedVersion: string;
  expectedContentSha256: string;
  expectedInstallationVersion?: number | undefined;
};

export type InstalledSkill = {
  skillReceipt?: import("./skills").SkillWriteReceipt | undefined;
  capabilityId: string;
  pluginId: string;
  pluginVersionId: string;
  facetId: string;
  pluginInstallationId: string;
  facetInstallationId: string;
  installationVersion: number;
  source: SkillInstallationSource;
  version: string;
  sourceUrl: string;
  sourceCommit: string;
  contentSha256: string;
  name: string;
  status: "installed";
};

export type CapabilityComponentOwner = {
  kind: "direct" | "plugin" | "migration";
  id: string;
  removable: boolean;
};

export type InstalledSkillSummary = {
  capabilityId: string;
  pluginKey: string;
  installationVersion: number;
  name: string;
  description: string;
  category: string;
  tags: string[];
  provenance: string;
  source: SkillInstallationSource;
  version: string;
  sourceUrl: string;
  repositoryUrl: string;
  sourceCommit: string;
  sourcePath: string;
  contentSha256: string;
  fileCount: number;
  totalBytes: number;
  license: string | null;
  installedAt: string;
  updatedAt: string;
  owners: CapabilityComponentOwner[];
};

export type ListInstalledSkillsResponse = {
  skills: InstalledSkillSummary[];
};

/** Reviewed library skills to add, `enabled` once added. */
export type ListLibrarySkillsResponse = {
  skills: CapabilityCatalogItem[];
};

export type SkillUninstallPreview = {
  capabilityId: string;
  installed: boolean;
  installationVersion: number | null;
  directOwner: CapabilityComponentOwner | null;
  remainingOwners: CapabilityComponentOwner[];
  removesRuntimeSkill: boolean;
};

export type UninstallSkillRequest = {
  expectedInstallationVersion: number;
};

export type UninstallSkillResult = {
  skillReleases?: import("./skills").SkillSourceReleaseReceipt[] | undefined;
  capabilityId: string;
  status: "not_installed" | "uninstalled" | "retained_by_other_owners";
  remainingOwners: CapabilityComponentOwner[];
};

export type ApiIntegrationProtocol = "openapi" | "graphql";
export type IntegrationDefinitionProvenance = "curated" | "workspace";

export type IntegrationFacetKind =
  | "tools"
  | "knowledge_source"
  | "inbound_trigger"
  | "delivery_destination"
  | "identity_link";

export type IntegrationFacetStatus = "active" | "paused" | "needs_attention" | "disabled";

export type IntegrationFacetDefinitionSummary = {
  facetKey: string;
  kind: Exclude<IntegrationFacetKind, "tools">;
  configSchema: Record<string, unknown>;
  capabilities: Record<string, unknown>;
};

export type IntegrationFacetBindingSummary = {
  id: string;
  facetKey: string;
  kind: Exclude<IntegrationFacetKind, "tools">;
  bindingKey: string;
  displayName: string;
  connectionId: string | null;
  status: IntegrationFacetStatus;
  config: Record<string, unknown>;
  version: number;
  hasCursor: boolean;
  lastSuccessAt: string | null;
  lastErrorCode: string | null;
  createdAt: string;
  updatedAt: string;
  directlyOwned: boolean;
  owners: CapabilityComponentOwner[];
  /**
   * Whether the caller may remove it: admins remove anything, a member only
   * what they added. Older servers omit it.
   */
  canRemove?: boolean | undefined;
};

export type IntegrationInstanceFacetsResponse = {
  capabilityId: string;
  instanceKey: string;
  providerDomain: string;
  connectionId: string | null;
  facets: {
    definition: IntegrationFacetDefinitionSummary;
    binding: IntegrationFacetBindingSummary | null;
  }[];
};

export type UpsertIntegrationFacetRequest = {
  displayName: string;
  config?: Record<string, unknown> | undefined;
  expectedVersion?: number | undefined;
  idempotencyKey: string;
};

export type MutateIntegrationFacetRequest = {
  expectedVersion: number;
  idempotencyKey: string;
};

export type IntegrationFacetMutationResult = {
  capabilityId: string;
  instanceKey: string;
  facetKey: string;
  status: "configured" | "paused" | "active";
  binding: IntegrationFacetBindingSummary;
};

export type IntegrationFacetRemovalResult = {
  capabilityId: string;
  instanceKey: string;
  facetKey: string;
  status: "not_configured" | "removed" | "retained_by_other_owners";
  binding: IntegrationFacetBindingSummary | null;
  remainingOwners: CapabilityComponentOwner[];
};

/**
 * Presentation-only consent copy served with an integration or connector.
 * Never grants a scope or replaces server-side authorization; the UI keeps a
 * generic fallback for any omitted field.
 */
export type IntegrationPresentation = {
  providerName?: string | undefined;
  icon?: "calendar" | "cloud" | "contacts" | "files" | "mail" | undefined;
  introduction?: string | undefined;
  capabilities?: { title: string; description: string }[] | undefined;
  permissionSummary?: string | undefined;
  scopeLabels?: Record<string, { label: string; description: string }> | undefined;
};

export type IntegrationDefinitionSummary = {
  id: string;
  name: string;
  summary: string;
  protocol: "openapi";
  provider: {
    id: "google" | "microsoft";
    domain: string;
  };
  authentication: {
    kind: "oauth2";
    scopes: string[];
  };
  presentation?: IntegrationPresentation | undefined;
  facets: IntegrationFacetDefinitionSummary[];
};

export type ListIntegrationDefinitionsResponse = {
  definitions: IntegrationDefinitionSummary[];
};

export type IntegrationSource =
  | { kind: "definition"; definitionId: string }
  | { kind: "openapi"; url: string; baseUrl?: string | undefined }
  | { kind: "graphql"; endpoint: string; name?: string | undefined }
  | { kind: "auto"; url: string; baseUrl?: string | undefined };

/**
 * OpenAPI 3.x text (JSON or YAML, at most 8 MiB) sent in the request instead
 * of a URL. `sourceKey` is your stable identity for the Integration: reuse it
 * to update the same installation. Server URLs must be absolute or `baseUrl`
 * given. Calls still obey the deployment network policy, so an API on
 * localhost or a private address needs a public tunnel unless the operator
 * enables private targets. Send the same document again on install.
 */
export type InlineOpenApiDocumentSource = {
  kind: "openapi_document";
  sourceKey: string;
  document: string;
  baseUrl?: string | undefined;
};

/** Preview/install input sources. */
export type IntegrationSourceInput = IntegrationSource | InlineOpenApiDocumentSource;

/** Preview echo: an inline document is reported by digest, never its text. */
export type IntegrationSourceProjection =
  | IntegrationSource
  | {
      kind: "openapi_document";
      sourceKey: string;
      documentSha256: string;
      baseUrl?: string | undefined;
    };

export type PreviewApiIntegrationRequest = {
  source: IntegrationSourceInput;
  connectionId?: string | undefined;
  ownership?: ConnectionOwnership | undefined;
};

export type ApiIntegrationOAuthStartRequest = {
  definitionId: string;
  ownership?: ConnectionOwnership | undefined;
  connectionId?: string | undefined;
  returnPath?: string | undefined;
};

/** How a custom API's OAuth app authenticates at its token endpoint. */
export type CustomApiOAuthTokenEndpointAuthMethod =
  | "client_secret_post"
  | "client_secret_basic"
  | "none";

/**
 * A custom API's own OAuth 2.0 authorization-code app, configured by a
 * workspace administrator per API provider domain. The client secret is
 * write-only: responses say only whether one is stored.
 */
export type CustomApiOAuthApp = {
  providerDomain: string;
  authorizationUrl: string;
  tokenUrl: string;
  clientId: string;
  hasClientSecret: boolean;
  tokenEndpointAuthMethod: CustomApiOAuthTokenEndpointAuthMethod;
  scopes: string[];
  /** Whether sign-in and refresh send the RFC 8707 `resource` parameter. */
  sendResourceParameter: boolean;
  resource: string | null;
  /** The callback URL to register with the authorization server. */
  redirectUri: string;
  version: number;
  createdAt: string;
  updatedAt: string;
};

export type ListCustomApiOAuthAppsResponse = {
  apps: CustomApiOAuthApp[];
  /** The callback URL to register with every app's authorization server. */
  redirectUri: string;
};

export type SaveCustomApiOAuthAppRequest = {
  authorizationUrl: string;
  tokenUrl: string;
  clientId: string;
  /** A new client secret. Omit to keep the stored one when editing. */
  clientSecret?: string | undefined;
  tokenEndpointAuthMethod: CustomApiOAuthTokenEndpointAuthMethod;
  scopes: string[];
  sendResourceParameter: boolean;
  /** The RFC 8707 resource indicator; required when it is sent. */
  resource?: string | undefined;
  /** The version read before editing; omit to create a new app only. */
  expectedVersion?: number | undefined;
};

export type CustomApiOAuthStartRequest = {
  providerDomain: string;
  /** Required for a new Connection; a reconnect keeps the existing one's. */
  ownership?: ConnectionOwnership | undefined;
  connectionId?: string | undefined;
  returnPath?: string | undefined;
};

export type ApiIntegrationAuthPreview =
  | { kind: "none" }
  | { kind: "oauth2"; providerDomain: string; scopes: string[] }
  | {
      kind: "api_key";
      providerDomain: string;
      carrier: "header" | "query" | "cookie";
      name: string;
    }
  | { kind: "http"; providerDomain: string; scheme: string };

export type ApiIntegrationToolPreview = {
  id: string;
  operationKey: string;
  name: string;
  description: string;
  safety: "read" | "write" | "destructive";
  approvalMode: "never" | "ask";
  deprecated: boolean;
};

export type ApiIntegrationPreview = {
  source: IntegrationSourceProjection;
  definitionId: string;
  definitionProvenance: IntegrationDefinitionProvenance;
  protocol: ApiIntegrationProtocol;
  capabilityId: string;
  pluginKey: string;
  serverId: string;
  name: string;
  description: string | null;
  provider: string | null;
  providerDomain: string;
  baseUrl: string;
  sourceUrl: string | null;
  revisionId: string;
  contentSha256: string;
  auth: ApiIntegrationAuthPreview;
  connectionId: string | null;
  connectionOwnership: ConnectionOwnership | null;
  tools: ApiIntegrationToolPreview[];
  warnings: string[];
};

export type InstallApiIntegrationRequest = {
  source: IntegrationSourceInput;
  expectedRevisionId: string;
  expectedContentSha256: string;
  connectionId?: string | undefined;
  ownership?: ConnectionOwnership | undefined;
  instanceKey?: string | undefined;
  displayName?: string | undefined;
  expectedInstanceVersion?: number | undefined;
  allowedTools?: string[] | undefined;
  /**
   * Selected tools whose preview `approvalMode` is `"ask"` that should run
   * without per-call human approval (for example in scheduled or other
   * unattended sessions). Needs `capabilities:manage`; a curated definition
   * may forbid exempting specific operations (422). Declarative: omit it and every write tool asks
   * again. Connector Block and session approval policies still apply.
   */
  autoApprovedTools?: string[] | undefined;
};

export type InstalledApiIntegration = {
  capabilityId: string;
  pluginId: string;
  pluginVersionId: string;
  integrationFacetId: string;
  apiFacetId: string;
  pluginInstallationId: string;
  integrationFacetInstallationId: string;
  apiFacetInstallationId: string;
  installationVersion: number;
  instanceId: string;
  instanceKey: string;
  displayName: string;
  instanceVersion: number;
  revisionId: string;
  serverId: string;
  status: "installed";
};

export type ApiIntegrationInstallationSummary = {
  capabilityId: string;
  pluginKey: string;
  installationVersion: number;
  instanceId: string;
  instanceKey: string;
  displayName: string;
  instanceVersion: number;
  serverId: string;
  name: string;
  description: string | null;
  protocol: ApiIntegrationProtocol;
  definitionId: string;
  definitionProvenance: IntegrationDefinitionProvenance;
  providerDomain: string;
  baseUrl: string;
  sourceUrl: string | null;
  connected: boolean;
  requiresConnection: boolean;
  connectionId: string | null;
  /** True when the bound connection was revoked. */
  connectionRevoked?: true;
  /** When the bound connection was last used, or null when never or unbound. */
  connectionLastUsedAt?: string | null;
  ownership: "workspace" | "personal" | "none";
  allowedTools: string[];
  toolCount: number;
  approvalRequiredToolCount: number;
  revisionId: string;
  contentSha256: string;
  /**
   * Set on an instance a Personal workspace carries for its owner from another
   * workspace where they connected it "Only me"; it is managed there.
   */
  personalExtension?: { originWorkspaceId: string; originWorkspaceName: string };
  /**
   * Set when the organization serves it here (organization settings manage
   * it); `enabledHere` is false while this workspace turned it off.
   */
  organizationConnector?: {
    connectorId: string;
    login: "each_person" | "organization_key" | "none";
    /** How the API authenticates: what a person adds when each person signs in. */
    auth: ApiIntegrationAuthPreview;
    enabledHere: boolean;
  };
  /**
   * Whether the caller may remove this instance: admins remove any, a member
   * only one they added. Older servers omit it.
   */
  canRemove?: boolean | undefined;
};

export type ListApiIntegrationsResponse = {
  integrations: ApiIntegrationInstallationSummary[];
};

export type ApiIntegrationUninstallPreview = {
  capabilityId: string;
  instanceKey: string;
  displayName: string | null;
  installed: boolean;
  installationVersion: number | null;
  instanceVersion: number | null;
  directOwner: CapabilityComponentOwner | null;
  remainingOwners: CapabilityComponentOwner[];
  removesRuntimeIntegration: boolean;
  removesDefinition: boolean;
};

export type UninstallApiIntegrationRequest = {
  expectedInstallationVersion: number;
  expectedInstanceVersion: number;
};

export type UninstallApiIntegrationResult = {
  capabilityId: string;
  instanceKey: string;
  status: "not_installed" | "uninstalled" | "retained_by_other_owners";
  remainingOwners: CapabilityComponentOwner[];
  definitionStatus: "retained" | "disabled";
};

export type PluginManifestComponent =
  | { key: string; kind: "skill"; url: string }
  | { key: string; kind: "integration"; source: IntegrationSource }
  | { key: string; kind: "mcp"; serverId: string };

export type PluginManifest = {
  schemaVersion: 1;
  pluginKey: string;
  version: string;
  name: string;
  description: string;
  category: string;
  tags: string[];
  components: PluginManifestComponent[];
};

export type PluginComponentBinding = {
  connectionId?: string | undefined;
  instanceKey?: string | undefined;
  displayName?: string | undefined;
};

export type PreviewPluginRequest = {
  url: string;
  bindings?: Record<string, PluginComponentBinding> | undefined;
};

export type PluginComponentPreview = {
  key: string;
  kind: "skill" | "integration" | "mcp";
  name: string;
  capabilityId: string;
  digest: string;
  connectionRequired: boolean;
  connectionId: string | null;
  instanceKey: string | null;
  displayName: string | null;
  facts: Record<string, unknown>;
};

export type PluginUpdateDiff = {
  fromVersion: string | null;
  toVersion: string;
  added: string[];
  removed: string[];
  changed: string[];
  unchanged: string[];
};

export type PluginPreview = {
  sourceUrl: string;
  manifest: PluginManifest;
  manifestDigest: string;
  installed: boolean;
  installationVersion: number | null;
  components: PluginComponentPreview[];
  diff: PluginUpdateDiff;
};

export type InstallPluginRequest = {
  url: string;
  expectedManifestDigest: string;
  expectedComponents: Array<{ key: string; digest: string }>;
  bindings?: Record<string, PluginComponentBinding> | undefined;
  idempotencyKey: string;
  expectedInstallationVersion?: number | undefined;
};

export type InstalledPlugin = {
  skillPublications?: import("./skills").SkillPublicationReceipt[] | undefined;
  skillWrites?: import("./skills").SkillWriteReceipt[] | undefined;
  skillReleases?: import("./skills").SkillSourceReleaseReceipt[] | undefined;
  pluginKey: string;
  version: string;
  pluginId: string;
  pluginVersionId: string;
  pluginInstallationId: string;
  installationVersion: number;
  componentCount: number;
  status: "installed";
};

export type PluginInstallationSummary = {
  pluginKey: string;
  version: string;
  name: string;
  description: string;
  category: string;
  tags: string[];
  logoUrl?: string | null | undefined;
  sourceUrl: string | null;
  manifestDigest: string;
  installationVersion: number;
  componentCount: number;
  status: "active" | "needs_attention";
  installedAt: string;
  updatedAt: string;
  /**
   * Whether the caller may remove this plugin: admins remove any, a member
   * only one they added. Older servers omit it.
   */
  canRemove?: boolean | undefined;
};

export type ListInstalledPluginsResponse = {
  plugins: PluginInstallationSummary[];
};

export type PluginUninstallComponentImpact = {
  capabilityId: string;
  kind: "skill" | "integration" | "mcp";
  retainedByOtherOwners: boolean;
  name: string;
  disposition: "removed" | "retained" | "inactive";
  retentionReasons: Array<"other_owners" | "customized" | "re_scoped" | "registry_unavailable">;
  remainingOwners: Array<{
    kind: "direct" | "plugin" | "migration";
    name: string;
  }>;
  skillId?: string | undefined;
};

export type PluginUninstallPreview = {
  pluginKey: string;
  installed: boolean;
  version: string | null;
  installationVersion: number | null;
  previewToken?: string | undefined;
  components: PluginUninstallComponentImpact[];
};

export type UninstallPluginRequest = {
  expectedInstallationVersion: number;
  expectedPreviewToken?: string | undefined;
  idempotencyKey: string;
};

export type UninstallPluginResult = {
  skillReleases?: import("./skills").SkillSourceReleaseReceipt[] | undefined;
  pluginKey: string;
  status: "not_installed" | "uninstalled";
  retainedComponents: string[];
};

// --- GitHub ---------------------------------------------------------------------

export type GitHubRepository = {
  id: number;
  installationId: number;
  fullName: string;
  name: string;
  private: boolean;
  htmlUrl: string;
  cloneUrl: string;
  defaultBranch: string;
  accountLogin: string;
  accountType: string | null;
  /** GitHub's archived flag, when the provider reported it. */
  archived?: boolean | undefined;
  /** GitHub's reported size in kilobytes, when reported. Zero means empty. */
  sizeKb?: number | undefined;
};

export type GitHubRepositoryScope = "all" | "selected";

export type GitHubBindingStatus = "disabled" | "unbound" | "bound";

export type GitHubAppSetupMode = "platform" | "operator";

export type GitHubInstallationLifecycle = "active" | "suspended" | "deleted" | "unverified";

/**
 * Why an installation is not active, in terms of the fix. Null while active;
 * servers before this field omit it.
 */
export type GitHubInstallationIssue =
  | "uninstalled"
  | "suspended"
  | "no_repositories"
  | "owner_unconfirmed"
  | "github_unreachable"
  | "account_changed";

export type GitHubInstallationBinding = {
  installationId: number;
  githubAccountId: number | null;
  accountLogin: string | null;
  accountType: string | null;
  lifecycle: GitHubInstallationLifecycle;
  issue?: GitHubInstallationIssue | null | undefined;
  repositoryScope: GitHubRepositoryScope;
  repositoryCount: number;
  /** Opengeni-owned entry point for changing the installation's repository allowlist. */
  configureUrl: string | null;
  createdAt: string;
  updatedAt: string;
};

export type GitHubAppInfo = {
  configured: boolean;
  /** Truthful workspace binding state; server App credentials alone are not a binding. */
  status: GitHubBindingStatus;
  /** Platform deployments expose installation only; operator deployments may create an App. */
  setupMode: GitHubAppSetupMode;
  appId: string | null;
  clientId: string | null;
  appSlug: string | null;
  /**
   * What to write in a pull request or issue comment to mention the GitHub
   * App ("@opengeni-ai"). Null without a configured App. Older servers omit it.
   */
  mentionHandle?: string | null | undefined;
  /** Fresh OAuth-first existing-installation discovery and install entry point. */
  installUrl: string | null;
  /** Compatibility alias for installUrl. */
  linkUrl: string | null;
  /** Installation bindings owned independently by this workspace. */
  installations: GitHubInstallationBinding[];
  /** Setting names still missing when `configured` is false. */
  missing: string[];
};

export type GitHubRepositoriesResponse = {
  repositories: GitHubRepository[];
};

export type GitHubActionPolicyDecision = "allow" | "ask" | "block";
export type GitHubActionPolicyEffectiveDecision = GitHubActionPolicyDecision | "mixed";
export type GitHubActionPolicyGroup = "routine" | "review" | "merge";
/**
 * The groups of a personal actor. `sensitive` (Settings and deletions) covers
 * repository settings, secrets, environments, deletions, tag and
 * default-branch rewrites and unrecognised requests made with `gh` or Git. It
 * defaults to Ask.
 */
export type PersonalGitHubActionPolicyGroup = GitHubActionPolicyGroup | "sensitive";

export type GitHubActionPolicyActor =
  | { kind: "workspace_app"; installationId: number }
  | { kind: "personal"; connectionId: string };

export type GitHubActionPolicyActorState = GitHubActionPolicyActor & {
  label: string;
  /** `sensitive` is present for personal actors only. */
  groups: Record<GitHubActionPolicyGroup, GitHubActionPolicyEffectiveDecision> & {
    sensitive?: GitHubActionPolicyEffectiveDecision;
  };
};

export type GitHubActionPoliciesResponse = {
  enabled: boolean;
  actors: GitHubActionPolicyActorState[];
};

export type UpdateGitHubActionPolicyRequest = {
  actor: GitHubActionPolicyActor;
  /** `sensitive` applies only to personal actors. */
  group: PersonalGitHubActionPolicyGroup;
  decision: GitHubActionPolicyDecision;
};

export type VerifyPublicGitHubRepositoryRefRequest = {
  url: string;
  ref: string;
};

export type VerifyPublicGitHubRepositoryRefResponse = {
  owner: string;
  name: string;
  fullName: string;
  canonicalUrl: string;
  cloneUrl: string;
  defaultBranch: string;
  ref: string;
  commitSha: string;
};

export type GitHubRepositoryBranch = {
  name: string;
  isDefault: boolean;
};

export type ListGitHubRepositoryBranchesOptions = {
  cursor?: number | undefined;
  limit?: number | undefined;
};

export type GitHubRepositoryBranchesResponse = {
  branches: GitHubRepositoryBranch[];
  nextCursor: number | null;
};

export type CreateGitHubAppManifestRequest = {
  appName?: string | undefined;
  organization?: string | undefined;
  public?: boolean | undefined;
  includeCiPermissions?: boolean | undefined;
};

export type CreateGitHubAppManifestResponse = {
  /** GitHub URL to POST the manifest to (personal or organization flow). */
  actionUrl: string;
  state: string;
  manifest: Record<string, unknown>;
};

// --- Billing --------------------------------------------------------------------

export type BillingMode = "disabled" | "stripe";

export type EntitlementsMode = "none" | "static" | "managed";

export type PromotionalCreditScope = {
  label: string;
  eligibleModelIds: string[];
};

export type PromotionalCreditBalance = PromotionalCreditScope & {
  grantId: string;
  remainingMicros: number;
  /** Also pays for dictation and live voice, like general credits (signup credits). */
  coversVoice?: boolean | undefined;
  /** Monthly scoped allowance; allocated before other promotions. */
  planCredit?: boolean | undefined;
  /** Free funding unavailable for new admission under an active promotion hold. */
  held?: boolean | undefined;
};

export type {
  BillingPlanBalance,
  SubscriptionPlan,
  SubscriptionPlanCatalog,
  BillingSubscriptionCatalog,
  BillingAutoTopUpSettings,
  UpdateBillingAutoTopUpRequest,
  CreateBillingAutoTopUpSetupSessionRequest,
  CreateBillingAutoTopUpSetupSessionResponse,
  BillingCardVerificationStatus,
  CreateBillingCardVerificationSessionRequest,
  CreateBillingCardVerificationSessionResponse,
  ConfirmBillingCardVerificationRequest,
  CreateSubscriptionCheckoutRequest,
  CreateSubscriptionCheckoutResponse,
  ChangeBillingSubscriptionRequest,
  CancelBillingSubscriptionRequest,
  BillingSubscriptionChange,
} from "@opengeni/contracts";
import type { BillingPlanBalance } from "@opengeni/contracts";

export type BillingBalance = {
  accountId: string;
  balanceMicros: number;
  currency: "usd";
  updatedAt: string;
  generalBalanceMicros?: number | undefined;
  /** Credits outside plan credit (top-ups, operator grants). API usage spends only this. */
  creditsMicros?: number | undefined;
  /** Credit debt from API usage. Plan credit never repays it. */
  apiDebtMicros?: number | undefined;
  /** Paid plan credit the own-key platform fee may draw (app use only). */
  paidPlanCreditMicros?: number | undefined;
  /** Paid-for credits the own-key platform fee may draw. */
  paidCreditsMicros?: number | undefined;
  /** Own-key platform fees charged this calendar month (UTC). */
  byokPlatformFeeMonthMicros?: number | undefined;
  /** Own-key fees that ran past paid credit; the next top-up repays it. */
  byokFeeDebtMicros?: number | undefined;
  promotionalCredits?: PromotionalCreditBalance[] | undefined;
  heldCreditMicros?: number | undefined;
  heldGeneralCreditMicros?: number | undefined;
  promotionDecision?: "eligible" | "verification_required" | "held" | "denied" | undefined;
  plan?: BillingPlanBalance | null | undefined;
};

export const KNOWN_USAGE_EVENT_TYPES = [
  "agent_run.created",
  "agent_run.completed",
  "model.tokens",
  "model.cost",
  "model.provider_cost",
  "model.estimated_provider_cost",
  "file.uploaded",
  "file.deleted",
  "document.indexed",
  "scheduled_task.fired",
  "knowledge_source_sync.fired",
  "knowledge_source_sync.completed",
  "knowledge_source_sync.items",
  "knowledge_source_sync.bytes",
  "api_key.request",
  // sandbox warm-time metering (P2.1) — mirrors contracts UsageEventType.
  "sandbox.warm_seconds",
  "sandbox.warm_cost",
] as const;

export type KnownUsageEventType = (typeof KNOWN_USAGE_EVENT_TYPES)[number];

export type UsageEventType = KnownUsageEventType | (string & {});

export type UsageEvent = {
  /** Stateless usage on the model.cost marker; provider cost is not a credit charge. */
  modelCall?: import("@opengeni/contracts").StatelessModelUsage | undefined;
  /** Caller attribution only; does not select the payer or workspace. */
  tenantLabel?: string | undefined;
  id: string;
  workspaceId: string;
  accountId: string;
  subjectId: string | null;
  eventType: UsageEventType;
  quantity: number;
  unit: string;
  sourceResourceType: string | null;
  sourceResourceId: string | null;
  idempotencyKey: string;
  occurredAt: string;
  recordedAt: string;
  exportedToBillingAt: string | null;
  billingProviderEventId: string | null;
};

export type EntitlementValue = boolean | string | number | string[];

export type Entitlements = Record<string, EntitlementValue>;

export type BillingSummary = {
  mode: BillingMode;
  balance: BillingBalance;
};

export type BillingUsageResponse = {
  balance: BillingBalance;
  usage: UsageEvent[];
};

export type InsightsRange = "today" | "week" | "month" | "ytd";

export type InsightsBillingPath = "opengeni_credits" | "external";

export type InsightsPricingSource = "configured_list_price" | "gateway_reported";

export type InsightsModelUsageRow = {
  id: string;
  model: string;
  provider: string;
  billing: InsightsBillingPath;
  calls: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  cacheInputTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  tokenKnownCalls: number;
  cacheKnownCalls: number;
  creditUsd: number;
  estimatedProviderUsd: number;
  estimatedProviderCostKnownCalls: number;
  equivalentCreditUsd: number;
  equivalentCreditCostKnownCalls: number;
};

export type InsightsSeriesPoint = {
  label: string;
  modelCostUsd: number;
  estimatedProviderUsd: number;
  estimatedProviderCostKnownCalls: number;
  equivalentCreditUsd: number;
  equivalentCreditCostKnownCalls: number;
  warmSeconds: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  cacheInputTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  tokenKnownCalls: number;
  cacheKnownCalls: number;
  cacheHitPct: number;
  calls: number;
};

export type InsightsScope = {
  rootSessionId: string | null;
  sessionId: string | null;
};

export type InsightsDepthBucket = {
  depth: number;
  sessions: number;
};

export type InsightsModelFacet = {
  provider: string;
  model: string;
};

export type InsightsSpendDriver = {
  id: string;
  groupBy: "root_session" | "schedule";
  label: string;
  creditUsd: number;
  estimatedProviderUsd: number;
  estimatedProviderCostKnownCalls: number;
  equivalentCreditUsd: number;
  equivalentCreditCostKnownCalls: number;
  tokens: number;
  cacheHitPct: number;
  pctOfCreditUsd: number;
  pctOfTokens: number;
  deltaUsdVsPrior: number;
};

export type InsightsProjectRow = {
  id: string;
  kind: "project" | "other" | "unfiled" | "unavailable" | "deleted";
  label: string;
  projects: number;
  rootSessions: number;
  calls: number;
  creditUsd: number;
  estimatedProviderUsd: number;
  estimatedProviderCostKnownCalls: number;
  tokens: number;
  cacheHitPct: number | null;
};

export type InsightsWarmGroupRow = {
  id: string;
  groupId: string;
  label: string;
  backend: string | null;
  warmSeconds: number;
  sessionsAttached: number;
};

export type InsightsLiveWarmLease = {
  id: string;
  groupId: string;
  backend: string;
  turnHolders: number;
  viewerHolders: number;
  warmForLabel: string;
  warmSeconds: number;
};

export type InsightsFloorSession = {
  id: string;
  title: string;
  state: "running" | "paused" | "failed" | "idle" | "compacting" | "waiting";
  depth: number;
  model: string | null;
  provider: string | null;
  ageLabel: string;
  cacheHitPct: number | null;
  route: string | null;
};

export type InsightsScheduleRow = {
  id: string;
  name: string;
  fires: number;
  creditUsd: number | null;
  estimatedProviderUsd: number | null;
  estimatedProviderCostKnownCalls: number | null;
  equivalentCreditUsd: number | null;
  equivalentCreditCostKnownCalls: number | null;
  tokens: number | null;
  cacheHitPct: number | null;
  billing: InsightsBillingPath | null;
};

export type InsightsModelCallRow = {
  id: string;
  occurredAt: string;
  recordedAt: string;
  sessionId: string;
  sessionTitle: string;
  turnId: string;
  provider: string;
  providerApi: string;
  model: string;
  billing: InsightsBillingPath;
  inputTokens: number | null;
  outputTokens: number | null;
  cachedTokens: number | null;
  cacheWriteTokens: number | null;
  reasoningTokens: number | null;
  totalTokens: number | null;
  creditUsd: number;
  estimatedProviderUsd: number | null;
  equivalentCreditUsd: number | null;
  pricingSource: InsightsPricingSource | null;
};

export type ModelContextContributionSource =
  | "workspace_instruction_policy"
  | "legacy_workspace_instructions"
  | "preference_registry_descriptor"
  | "company_profile"
  | "legacy_memory_v1"
  | "runtime_skill_catalog";

export type InsightsPromptContributionRow = {
  source: ModelContextContributionSource;
  items: number;
  utf8Bytes: number;
  estimatedTokens: number;
  calls: number;
};

export type InsightsPromptContributions = {
  estimatedTokens: number;
  utf8Bytes: number;
  coveredCalls: number;
  totalCalls: number;
  sources: InsightsPromptContributionRow[];
};

export type WorkspaceInsightsSnapshot = {
  range: InsightsRange;
  rangeLabel: string;
  priorLabel: string;
  seriesLabel: string;
  cacheSeriesLabel: string;
  windowStart: string;
  windowEnd: string;
  generatedAt: string;
  timezone: "UTC";
  models: InsightsModelUsageRow[];
  facets: InsightsModelFacet[];
  series: InsightsSeriesPoint[];
  depth: InsightsDepthBucket[];
  drivers: InsightsSpendDriver[];
  projects: InsightsProjectRow[];
  privateChats: {
    ownerKey: string;
    name: string | null;
    you: boolean;
    calls: number;
    tokens: number;
    creditUsd: number;
    estimatedProviderUsd: number;
    estimatedProviderCostKnownCalls: number;
  }[];
  privateChatsTruncated: boolean;
  schedules: InsightsScheduleRow[];
  recentCalls: InsightsModelCallRow[];
  promptContributions: InsightsPromptContributions;
  warmSeconds: number;
  priorWarmSeconds: number;
  warmGroups: InsightsWarmGroupRow[];
  liveWarm: InsightsLiveWarmLease[];
  floor: InsightsFloorSession[];
  selfhostedEnabled: boolean;
  /** Whether a session here can ask for a large compute sandbox; warm time
   * then counts a large one as that many standard ones. Absent from older
   * servers, which offer none. */
  largeSandboxOffered?: boolean | undefined;
  machinesOnline: number;
  workspaceCreditUsd: number;
  priorWorkspaceCreditUsd: number;
  creditUsd: number;
  priorCreditUsd: number;
  estimatedProviderUsd: number;
  priorEstimatedProviderUsd: number;
  estimatedProviderCostKnownCalls: number;
  priorEstimatedProviderCostKnownCalls: number;
  equivalentCreditUsd: number;
  priorEquivalentCreditUsd: number;
  equivalentCreditCostKnownCalls: number;
  priorEquivalentCreditCostKnownCalls: number;
  modelCalls: number;
  priorInputTokens: number;
  priorTotalTokens: number;
  priorCacheHitPct: number;
  priorCalls: number;
  goalsActive: number;
  goalsCompleted: number;
  sessionsTouched: number;
  rootSessions: number;
  deepestDepth: number;
  deepestSessionTitle: string;
  avgDepth: number;
  warmIdleNow: number;
  billableTokensUsed: number;
  billableTokenCap: number | null;
  agentRunsUsed: number;
  agentRunCap: number | null;
  modelFilterActive: boolean;
  dataThrough: string | null;
  cacheHitPct: number;
  scope: InsightsScope;
  driverGroups: number;
  driversTruncated: boolean;
  facetsTruncated: boolean;
  recentCallsTruncated: boolean;
};

export type WorkspaceInsightsResponse = {
  snapshot: WorkspaceInsightsSnapshot;
};

export type BillingEntitlementsResponse = {
  accountId: string;
  mode: EntitlementsMode;
  entitlements: Entitlements;
};

export type CreateCheckoutRequest = {
  accountId?: string | undefined;
  /**
   * USD amount with cent precision (server enforces min/max). Required unless
   * `promotionCode` is given; a fixed-amount USD code then sets the amount.
   */
  amountUsd?: number | undefined;
  /** A Stripe promotion code to apply up front, as the customer typed it. */
  promotionCode?: string | undefined;
  successUrl?: string | undefined;
  cancelUrl?: string | undefined;
};

export type CreateCheckoutResponse = {
  checkoutSessionId: string;
  url: string;
  /** The credits this checkout grants once it completes. */
  amountUsd?: number | undefined;
  promotionalScope?: PromotionalCreditScope | undefined;
};

/** Where one checkout stands, and whether its credits reached the balance. */
export type BillingCheckoutStatus = {
  checkoutSessionId: string;
  status: "open" | "complete" | "expired";
  credit: {
    state: "pending" | "granted";
    amountMicros: number;
    currency: "usd";
    /** True when a coupon covered the whole checkout, so nothing was charged. */
    free: boolean;
    promotionalScope?: PromotionalCreditScope | undefined;
  };
  balance: BillingBalance | null;
};

export type CreateBillingPortalRequest = {
  accountId?: string | undefined;
  returnUrl?: string | undefined;
};

export type CreateBillingPortalResponse = {
  portalSessionId: string;
  url: string;
};

export type ListBillingReceiptsQuery = {
  accountId?: string | undefined;
  /** The nextCursor of the previous page. */
  cursor?: string | undefined;
  /** Receipts per page, 1 to 50. Defaults to 10. */
  limit?: number | undefined;
};

/**
 * One successful payment and where to download its receipt: plan invoices,
 * credit purchases and automatic top-ups alike. Amounts are in the currency's
 * smallest unit (cents for USD).
 */
export type BillingReceipt = {
  id: string;
  createdAt: string;
  kind: "plan" | "credits" | "auto_top_up" | "other";
  /** What the payment was for, in a few words. */
  description: string;
  amount: number;
  currency: string;
  amountRefunded: number;
  refunded: boolean;
  /** Stripe's receipt for the payment. */
  receiptUrl: string | null;
  /** The invoice page and PDF when the payment paid an invoice. */
  invoiceUrl: string | null;
  invoicePdfUrl: string | null;
};

export type ListBillingReceiptsResponse = {
  receipts: BillingReceipt[];
  nextCursor: string | null;
};

export type UserMessageEventInput = {
  type: "user.message";
  clientEventId?: string | undefined;
  payload: {
    text: string;
    annotations?: SubmittedTimelineAnnotation[] | undefined;
    modelContext?: string | undefined;
    /**
     * IANA time zone of the person sending the message (for example
     * `Europe/Oslo`), so the model sees the message's local time. In a
     * browser or app the client fills in the device's zone when this is
     * omitted; invalid names are dropped.
     */
    timeZone?: string | undefined;
    /**
     * The dictations this message was spoken as: ids of dictation recordings
     * taken into this chat (`takeDictation`) whose text it carries. The chat's
     * agent gets a reference to their audio with this message only.
     */
    dictationRecordingIds?: string[] | undefined;
    resources?: ResourceRef[] | undefined;
    model?: string | undefined;
    reasoningEffort?: ReasoningEffort | undefined;
    latencyMode?: LatencyMode | undefined;
    controlEtag?: string | undefined;
    expectedDraftRevision?: number | undefined;
    mcpCredentialUpdates?: SessionMcpCredentialUpdateInput[] | undefined;
    connectionAccounts?: McpConnectionAccountSelection[] | undefined;
    personalResourceAttachment?: PersonalResourceAttachmentIntent | undefined;
  };
};

/**
 * Stable fields of each `session.requiresAction` `payload.approvals[]` entry.
 * Entries also carry producer-specific compatibility fields (`rawItem` on a
 * turn's first pause, `raw` on later ones); read only these three. Events
 * written before these fields existed need `approvalsFromRequiresAction`
 * from `@opengeni/react` or `approvalIdentifier` from `@opengeni/contracts`.
 */
export type SessionApprovalRequest = {
  /** Pass as `sendApprovalDecision({ approvalId })`; this is the tool call id. */
  id: string;
  /** Model-visible tool name, for example `crm__update_record`. */
  name: string;
  /** Tool arguments as the model produced them (usually a JSON string). */
  arguments: unknown;
  /**
   * Present when the tool's MCP server stopped mid-call to ask the person
   * (form elicitation). Approving sends `elicitationRound: elicitation.round`
   * and the answers as `content`, keyed by `requests[].id` and then by field
   * name; omitted fields take the form's defaults. Rejecting tells the server
   * the person declined.
   */
  elicitation?: McpElicitationApprovalRequest | undefined;
  [compatibilityField: string]: unknown;
};

export type UserApprovalDecisionEventInput = {
  type: "user.approvalDecision";
  clientEventId?: string | undefined;
  payload: {
    /** `session.requiresAction` `approvals[].id` (the pending tool call id). */
    approvalId: string;
    decision: "approve" | "reject";
    message?: string | undefined;
    /** Answers to the approval's `elicitation` forms; only with `approve`. */
    content?: McpElicitationContent | undefined;
    /** The `elicitation.round` an approval answers; required to approve one. */
    elicitationRound?: number | undefined;
    /** Server-owned header rotation applied atomically when the response is accepted. */
    mcpCredentialUpdates?: SessionMcpCredentialUpdateInput[] | undefined;
  };
};

export type UserHumanInputResponseEventInput = {
  type: "user.humanInputResponse";
  clientEventId?: string | undefined;
  payload: {
    requestId: string;
    response: SubmitHumanInputResponseRequest;
    /** Server-owned header rotation applied atomically when the response is accepted. */
    mcpCredentialUpdates?: SessionMcpCredentialUpdateInput[] | undefined;
  };
};

/** Control/user events a client may POST to a session's event log. */
export type ClientSessionEventInput =
  | UserMessageEventInput
  | UserApprovalDecisionEventInput
  | UserHumanInputResponseEventInput;

// ── Bring-your-own-compute: Machines dashboard + per-machine metrics (M10) ────
// Hand-written mirrors of the `@opengeni/contracts` MetricSample / MachineView /
// MachinesResponse / MachineMetricsSeriesResponse (pinned by contract-parity).
// M9 imports THESE so the dashboard UI never drifts from the API.

/** A point-in-time machine metrics sample. `gpuUtilPct`/`gpuMemBytes` are null
 *  when no GPU was present (not-reported, never a real zero); the bytes/load are
 *  numbers; `sampledAt` is an ISO-8601 instant. */
export type MetricSample = {
  cpuPct: number;
  load1: number;
  load5: number;
  load15: number;
  memUsedBytes: number;
  memTotalBytes: number;
  diskUsedBytes: number;
  diskTotalBytes: number;
  gpuUtilPct: number | null;
  gpuMemBytes: number | null;
  runQueue: number;
  sampledAt: string;
};

/** The derived dashboard state of a machine (M3 liveness + consent/display
 *  reasons + the in-flight device-flow). */
export type MachineState =
  | "online"
  | "reconnecting"
  | "offline"
  | "consent_required"
  | "display_unavailable"
  | "enrolling";

export type MachineKind =
  | "docker"
  | "modal"
  | "local"
  | "daytona"
  | "runloop"
  | "e2b"
  | "blaxel"
  | "cloudflare"
  | "vercel"
  | "selfhosted"
  | "opensandbox"
  | "compute";

export type MachineConnectionAuthority = {
  state: "not_applicable" | "unclaimed" | "active" | "expired";
  generation: number;
  supersededCount: number;
  leaseExpiresAt: string | null;
  duplicateRunnerDeniedCount: number;
  duplicateRunnerDeniedAt: string | null;
  authenticationError?: "credentials_expired" | null | undefined;
};

export type MachineRuntimeCapabilities = {
  exec: boolean;
  filesystem: boolean;
  git: boolean;
  pty: boolean;
  desktop: boolean;
  opStream: boolean;
  browserBridge: boolean;
  operationResourcePolicy: boolean;
  operationCpuQuota: boolean;
  transactionalFsWrite: boolean;
  /** The agent renews its credentials on request, so screen control turns on in place. */
  credentialRenew: boolean;
  /** The live agent's credentials carry screen-control consent; null when unknown. */
  screenControl: boolean | null;
};

/** The three macOS Privacy & Security grants desktop capture and input need. */
export type MachineMacPermissions = {
  screenRecording: boolean;
  accessibility: boolean;
  inputMonitoring: boolean;
};

export type MachineUpdateStatus =
  | "requested"
  | "accepted"
  | "waiting_for_idle"
  | "downloading"
  | "verifying"
  | "applying"
  | "restarting"
  | "succeeded"
  | "failed";

export type MachineUpdateState = {
  operationId: string;
  status: MachineUpdateStatus;
  targetVersion: string;
  expectedBinarySha256: string | null;
  errorCode: string | null;
  blockers?: Array<{ kind: string; count: number }> | undefined;
  retryable: boolean;
  rolledBack: boolean;
  requestedAt: string;
  updatedAt: string;
  completedAt: string | null;
};

export type MachineRuntime = {
  installedVersion: string | null;
  binarySha256: string | null;
  updateChannel: "stable" | "beta" | null;
  desiredVersion: string | null;
  versionState: "unknown" | "current" | "outdated" | "ahead" | "updating" | "update_failed";
  /** Required installer bootstrap when a legacy updater cannot safely replace the install. */
  updateBlockedReason?: string | null | undefined;
  capabilities: MachineRuntimeCapabilities;
  update: MachineUpdateState | null;
  /** Live macOS permissions; null off macOS or when the agent does not report them. */
  macPermissions: MachineMacPermissions | null;
};

export type UpdateMachineAgentResponse = {
  operationId: string;
  accepted: boolean;
  targetVersion: string;
};

/** POST /v1/workspaces/:ws/machines/:enrollmentId/screen-control response.
 * active: on now. pending: allowed, and turns on by itself when the machine
 * reconnects (offline), after its agent update (agent_update_required), or on
 * a retry (renewal_failed). reconnect_required: run the connect command on the
 * machine again. */
export type EnableMachineScreenControlResponse = {
  status: "active" | "pending";
  reason: "offline" | "agent_update_required" | "renewal_failed" | "reconnect_required" | null;
  message: string | null;
};

/** macOS Privacy & Security panes the agent needs for desktop capture/input. */
export type MachinePrivacySettingsPane = "screen_recording" | "accessibility" | "input_monitoring";

/** POST /v1/workspaces/:ws/machines/:enrollmentId/privacy-settings body. */
export type OpenMachinePrivacySettingsRequest = {
  pane: MachinePrivacySettingsPane;
};

/** Who can use a Connected Machine: everyone in its workspace, or one person. */
export type MachineAudience = "workspace" | "only_me";

/** POST /v1/workspaces/:ws/machines/:enrollmentId/audience/preview body.
 * `ownerSubjectId` names who owns the machine as Only me (defaults to the
 * caller; naming someone else needs workspace admin). */
export type MachineAudiencePreviewRequest = {
  audience: MachineAudience;
  ownerSubjectId?: string;
};

/** PUT /v1/workspaces/:ws/machines/:enrollmentId/audience body: apply the
 * previewed plan at the generation it was read at. */
export type ChangeMachineAudienceRequest = MachineAudiencePreviewRequest & {
  expectedGeneration: number;
};

/** What the change does to one thing on the machine. `move_off`: the chat
 * leaves the machine (its history and files stay). `keep`: the owner's chat
 * stays. `pause`: another person's schedule that runs on the machine; the new
 * owner's own schedules keep running and are not listed. `make_only_me` is no
 * longer produced. `remove_first`: the same computer is connected a second
 * time. */
export type MachineAudienceAction = "move_off" | "keep" | "make_only_me" | "pause" | "remove_first";

/** One thing an audience change affects. Another member's private chat or
 * schedule is listed without its title or owner. */
export type MachineAudienceItem = {
  kind: "chat" | "schedule" | "duplicate_connection";
  action: MachineAudienceAction;
  sessionId: string | null;
  scheduledTaskId: string | null;
  enrollmentId: string | null;
  workspaceId: string | null;
  relation: "other_member" | "owner_shared" | "owner_private" | "other_workspace" | null;
  visibility: "user_private" | "workspace_shared" | null;
  title: string | null;
  ownerSubjectId: string | null;
  /** A running turn in this chat stops for good. */
  stopsTurn: boolean;
  /** Agent commands still running in this chat that stop. */
  stopsCommands: number;
};

/** Counts of what one change does. */
export type MachineAudienceSummary = {
  keptChats: number;
  keptSharedChats: number;
  movedOffChats: number;
  /** No longer produced: always 0. */
  schedulesMadeOnlyMe: number;
  schedulesPaused: number;
  stoppedTurns: number;
  stoppedCommands: number;
  notifiedPeople: number;
};

/** POST .../audience/preview response: everything one confirmation does.
 * `ready` is false only while the same computer is also connected as a
 * separate machine. */
export type MachineAudiencePreview = {
  enrollmentId: string;
  sandboxId: string;
  machineName: string;
  currentAudience: MachineAudience;
  targetAudience: MachineAudience;
  generation: number;
  ownerSubjectId: string | null;
  summary: MachineAudienceSummary;
  items: MachineAudienceItem[];
  ready: boolean;
};

/** PUT .../audience response. The machine keeps its sandbox ID and connection. */
export type ChangeMachineAudienceResponse = {
  enrollmentId: string;
  sandboxId: string;
  previousAudience: MachineAudience;
  audience: MachineAudience;
  ownerSubjectId: string | null;
  generation: number;
  summary: MachineAudienceSummary;
  detachedSessionIds: string[];
  keptSessionIds: string[];
};

/** POST /v1/workspaces/:ws/machines/:enrollmentId/privacy-settings response. */
export type OpenMachinePrivacySettingsResponse = {
  opened: boolean;
  message: string | null;
};

export type MachineOperationPolicy = {
  memoryMaxBytes: number | null;
  memoryHighBytes: number | null;
  cpuMaxMillicores: number | null;
  revision: number;
  updatedAt: string | null;
};

export type UpdateMachineOperationPolicyRequest = {
  memoryMaxBytes: number | null;
  memoryHighBytes: number | null;
  /** Omitted preserves the current CPU limit for older/partial clients; null clears. */
  cpuMaxMillicores?: number | null;
  expectedRevision: number;
};

/** A machine as the Machines dashboard renders it (an enrolled selfhosted machine
 *  or the session's synthetic Modal group box, `isSessionGroup: true`). */
export type MachineView = {
  sandboxId: string;
  enrollmentId: string | null;
  scope: ResourceAuthorityScope;
  generation: number;
  name: string;
  kind: MachineKind;
  state: MachineState;
  active: boolean;
  isSessionGroup: boolean;
  workspaceGeneration: number | null;
  archiveGeneration: number | null;
  archiveComplete: boolean;
  os: string;
  arch: string;
  hasDisplay: boolean;
  /** Non-null only when a display exists but capture is blocked (macOS Screen
   *  Recording / TCC not granted) — the UI can surface "display: capture not
   *  granted". null == capture permitted OR headless. */
  desktopUnavailableReason?: string | null | undefined;
  allowScreenControl: boolean;
  sharedSessionCount: number;
  lastSeenAt: string | null;
  /** Secret-free single-runner authority diagnostics. */
  connectionAuthority: MachineConnectionAuthority;
  /** Exact build/update truth. Null means the runner predates runtime Hello
   * reporting or this is a managed-session group without a connected agent. */
  runtime: MachineRuntime | null;
  /** Explicit per-enrollment command memory policy. Null only for managed
   * session boxes; null limits on a real machine mean unrestricted. */
  operationPolicy: MachineOperationPolicy | null;
  metrics: MetricSample | null;
  /** Where an organization machine works; null for every other machine. */
  reach?: OrganizationComputeReach | null;
};

/** GET /v1/workspaces/:ws/machines — the dashboard list + the active-sandbox
 *  pointer (null activeSandboxId == the session's own group box is active). */
export type SessionMachineAccess = {
  sandboxId: string;
  machineName: string;
  ownerName: string | null;
  isOwner: boolean;
  queuedTurnBlocked: boolean;
  /** Results from other people's work (their workers' results and agent
   *  messages) waiting because only the machine's owner may start work on it,
   *  grouped by whose work it is. Older servers omit it. */
  waitingWork?: SessionWaitingWork[] | undefined;
  /** Messages other people sent here that wait because only the machine's
   *  owner may start work on it, grouped by sender. The owner's next message
   *  brings them to the agent; moving the chat to a machine the sender may
   *  use runs them. Older servers omit it. */
  waitingMessages?: SessionWaitingMessages[] | undefined;
  /** The next saved message is the machine owner's own and was approved for
   *  other machines, not this one, so it can't start here and no recheck
   *  helps: it runs after the chat moves to a machine it was approved for, or
   *  it is removed and sent again here. Older servers omit it. */
  queuedTurnNotApprovedHere?: boolean | undefined;
  /** Where that message may run: the owner's personal machines it was
   *  approved for. Listed only for its sender; empty for everyone else. */
  queuedTurnApprovedMachines?: SessionApprovedMachine[] | undefined;
};

export type SessionApprovedMachine = {
  sandboxId: string;
  machineName: string;
};

export type SessionWaitingMessages = {
  /** The sender's display name, when known. */
  name: string | null;
  /** The caller sent them. */
  isYou: boolean;
  messages: number;
};

export type SessionWaitingWork = {
  /** The person's display name, when known. */
  name: string | null;
  /** The waiting results come from the caller's own work. */
  isYou: boolean;
  results: number;
};

/** POST /v1/workspaces/:ws/sessions/:id/waiting-work/continue */
export type ContinueSessionWaitingWorkResponse = {
  /** How many waiting results the agent now continues with under your authority. */
  continued: number;
};

export type MachinesResponse = {
  activeSandboxId: string | null;
  activeEpoch: number;
  machines: MachineView[];
  sessionMachineAccess?: SessionMachineAccess | null | undefined;
  /**
   * False when the organization lets only its owners and admins connect new
   * machines of their own: an Only me machine, or any machine in a Personal
   * workspace. Omitted for an agent listing its own chat, and by older servers.
   */
  canConnectOwnMachine?: boolean | undefined;
};

/** GET /v1/workspaces/:ws/machines/:enrollmentId/metrics/series — the downsampled
 *  (~1/min) history the dashboard time-range reads. */
export type MachineMetricsSeriesResponse = {
  samples: MetricSample[];
};

/** POST /v1/workspaces/:ws/enrollments/:id/revoke body. */
export type RemoveEnrollmentRequest = {
  expectedUpdatedAt?: string;
  idempotencyKey?: string;
};

/** Typed removal/revocation outcome. Blocked outcomes preserve the exact
 * dependency and the action needed to make removal safe. */
export type RemoveEnrollmentResponse = {
  revoked: boolean;
  outcome: "removed" | "already_removed" | "blocked";
  enrollmentId: string;
  machineName: string | null;
  lastSeenAt: string | null;
  revokedAt: string | null;
  code:
    | "active_route"
    | "active_commands"
    | "machine_home"
    | "active_lease"
    | "recovery_pending"
    | "not_selfhosted"
    | null;
  message: string;
  action: string;
  dependentSessions: Array<{ id: string; title: string | null }>;
};

/** POST /v1/workspaces/:ws/sessions/:sessionId/active-sandbox — swap a session's
 *  active sandbox. `target` is a `MachineView.sandboxId`, or "session"/"default"
 *  to swap back to the session's own group box. */
export type SwapActiveSandboxRequest = {
  target: string;
};

/** The swap outcome (mirrors the server `FleetSwapResult`). `swapped` is true on a
 *  successful repoint OR a no-op (already there); `reason` carries the failure
 *  detail (unowned/offline target, or a lost epoch fence) when false. */
export type SwapActiveSandboxResponse = {
  swapped: boolean;
  activeSandboxId: string | null;
  activeEpoch: number;
  reason?: string;
  // Typed rejection discriminant (issue #341); present only when swapped is false.
  // Mirror of the `@opengeni/contracts` SwapActiveSandboxResponse.code enum.
  code?:
    | "stale_pointer"
    | "offline_enrollment"
    | "unsupported_backend_context"
    | "transient_establishment"
    | "home_unavailable_this_turn"
    | "workspace_root_unavailable"
    | "invalid_working_directory"
    | "concurrent_swap"
    | "personal_machine_permission_required"
    | "personal_machine_not_permitted"
    | "machine_access_required"
    | "recovery_in_progress"
    | "recovery_degraded"
    | "recovery_unrecoverable";
};

// ── Self-hosted enrollment UX (design 11) ────────────────────────────────────
// Hand-written mirrors of the `@opengeni/contracts` enrollment-UX request/response
// shapes. They remain type-only so ordinary SDK entries do not reach the contracts
// runtime. The click-Grant approve-page lookup/deny + the headless enroll-token
// mint/exchange.

/** Mirror of `@opengeni/contracts` EnrollmentOs. */
export type EnrollmentOs = "linux" | "macos" | "windows";
export type ResourceAuthorityScope = "organization" | "workspace" | "user";

/** POST /v1/enrollments/device/lookup body. */
export type DeviceEnrollmentLookupRequest = {
  userCode: string;
};

/** The presentational machine details the consent screen renders. */
export type DeviceEnrollmentLookupMachine = {
  machineName: string | null;
  os: EnrollmentOs;
  arch: string;
  canOfferDisplay: boolean;
  requestsScreenControl: boolean;
};

/** POST /v1/enrollments/device/lookup response (no secrets, no device_code). */
export type DeviceEnrollmentLookupResponse = {
  workspaceId: string;
  userCode: string;
  machine: DeviceEnrollmentLookupMachine;
  expiresAt: string;
};

/** POST /v1/workspaces/:ws/enrollments/device/approve body. */
export type DeviceEnrollmentApproveRequest = {
  userCode: string;
  allowScreenControl?: boolean;
  scope?: ResourceAuthorityScope;
};

/** POST /v1/workspaces/:ws/enrollments/device/approve response. */
export type DeviceEnrollmentApproveResponse = {
  approved: boolean;
  enrollmentId: string;
  sandboxId: string;
  allowScreenControl: boolean;
};

/** POST /v1/workspaces/:ws/enrollments/device/deny body. */
export type DeviceEnrollmentDenyRequest = {
  userCode: string;
};

/** POST /v1/workspaces/:ws/enrollments/device/deny response. */
export type DeviceEnrollmentDenyResponse = {
  denied: boolean;
};

/** POST /v1/workspaces/:ws/enrollments/token body. */
export type MintEnrollTokenRequest = {
  allowScreenControl?: boolean;
  /**
   * Who can use the machine. `user` makes it the signed-in caller's own
   * machine (requires a verified person: someone signed in, or a credential
   * acting as them, such as a personal API key or an organization key acting
   * `asUser`; a key, service or agent acting as itself gets 422); `workspace`
   * shares it with this workspace's members. Omitted mints the original
   * workspace-shared token.
   */
  scope?: EnrollTokenScope;
};

/** Who can use a machine connected with an enroll token. */
export type EnrollTokenScope = "user" | "workspace";

/** POST /v1/workspaces/:ws/enrollments/token response. The `token` is SECRET. */
export type MintEnrollTokenResponse = {
  token: string;
  expiresAt: string;
  expiresInSeconds: number;
  /** What the token grants. Absent from servers that predate scoped tokens,
   *  which always mint workspace-shared tokens. */
  scope?: EnrollTokenScope;
  allowScreenControl?: boolean;
};

/** The credential payload the headless exchange returns (a subset of the agent's
 *  EnrollmentCredentials — IDENTICAL to the device-flow poll authorized branch). */
export type EnrollmentCredentials = {
  agentId: string;
  workspaceId: string;
  bearer: string;
  subjectPrefix: string;
  natsUrls: string[];
  relayUrl: string;
  relayToken: string;
  natsAccountCreds: string;
  updatePublicKey: string;
  consentedWholeMachine: boolean;
  consentedScreenControl: boolean;
};

/** POST /v1/enrollments/token/exchange body (the headless / fleet enroll path). */
export type EnrollTokenExchangeRequest = {
  token: string;
  publicKey: string;
  os?: EnrollmentOs;
  arch?: string;
  machineName?: string;
  exposure?: "whole-machine";
  canOfferDisplay?: boolean;
  requestsScreenControl?: boolean;
};

/** POST /v1/enrollments/token/exchange response (wraps the credential shape). */
export type EnrollTokenExchangeResponse = {
  credentials: EnrollmentCredentials;
};

export type ModelConnectionAccessPolicy = {
  allowedModels: string[] | null;
  /**
   * The shared workspaces that may use the account; null for every shared
   * workspace, including new ones. A workspace's own account always keeps
   * serving its workspace. On a workspace's own route this is the list of
   * workspaces it serves, and only workspaces the caller also administers
   * can be added.
   */
  allowedWorkspaces: string[] | null;
  allowPersonalWorkspaces: boolean;
  /**
   * The chosen people (organization membership ids), or null when the account
   * is not limited to people. Requires `allowedWorkspaces: []` and
   * `allowPersonalWorkspaces: false`.
   */
  allowedPeople?: string[] | null;
  /** Explicit owner consent to share a personal subscription with the organization. */
  sharePersonal?: true;
  /**
   * Explicit consent to make a workspace's own account the organization's, so
   * that workspace's admins no longer manage it. Required on the organization
   * route before it can serve every shared workspace, Personal workspaces or
   * chosen people.
   */
  moveToOrganization?: true;
  version: number;
};
export type ModelConnectionAccessResponse = {
  policy: ModelConnectionAccessPolicy;
  models: Array<{ id: string; label: string }>;
  workspaces: Array<{ id: string; name: string }>;
  personalWorkspacesSupported: boolean;
  /** The account can be limited to chosen people. */
  peopleSupported?: boolean;
  /** Active members of the organization an administrator can choose. */
  people?: Array<{ id: string; name: string | null; email: string | null }>;
  /** Workspaces that use the account as their own; they always keep it for workspace choices. */
  localWorkspaceIds?: string[];
  /** The workspace whose administrators also manage the account, if any. */
  managedByWorkspaceId?: string | null;
  personalSharingSupported?: boolean;
};

export type ConnectorToolPermission = "allow" | "ask" | "block";
export type ConnectorToolPermissionEntry = {
  name: string;
  title?: string | undefined;
  description?: string | undefined;
  group: "read" | "write" | "other";
  permission: ConnectorToolPermission;
  inherited: boolean;
  approvalRequired: boolean;
  source?: "recommended" | "connector_default" | "tool" | "action" | "conflict";
  conditional?: boolean;
  actionPermissions?: Array<{
    actionName: string;
    permission: ConnectorToolPermission;
  }>;
};
export type ConnectorToolPermissionsResponse = {
  connectionId: string;
  serverId: string;
  defaultPermission: ConnectorToolPermission | null;
  tools: ConnectorToolPermissionEntry[];
  discoveryError: string | null;
  canManage: boolean;
  appliesTo?: "next_attempt";
  revision?: string;
  accountLabel?: string;
  instanceKey?: string;
  accounts?: Array<{
    connectionId: string;
    label: string;
    scope: "personal" | "workspace" | "none";
    instanceKey?: string;
  }>;
};
export type UpdateConnectorToolPermissionsRequest = {
  connectionId: string;
  permission: ConnectorToolPermission | null;
  expectedRevision?: string;
  instanceKey?: string;
} & (
  | { target: "default" }
  | { target: "tools"; toolNames: string[] }
  | { target: "action"; toolName: string; actionName: string }
);

/** Saved Allow/Ask/Block rules for a session MCP server the host attaches.
 * Tools without a rule follow `defaultPermission`, then the attaching session's
 * `requireApproval` recommendation (Ask), then Allow. */
export type SessionMcpToolPermissionsResponse = {
  connectionId: string;
  serverId: string;
  defaultPermission: ConnectorToolPermission | null;
  tools: Array<{ toolName: string; permission: ConnectorToolPermission }>;
  revision: string;
  canManage: boolean;
  appliesTo: "next_attempt";
};
/** `url` is the exact URL attached to sessions; `permission: null` resets. */
export type UpdateSessionMcpToolPermissionsRequest = {
  serverId: string;
  url: string;
  permission: ConnectorToolPermission | null;
  expectedRevision?: string;
} & ({ target: "default" } | { target: "tools"; toolNames: string[] });

/** Agent capability ids (see `@opengeni/contracts` agent-config). */
export type AgentCapabilityId =
  | "webSearch"
  | "humanInput"
  | "notifications"
  | "skills"
  | "goals"
  | "subagents"
  | "knowledge"
  | "schedules"
  | "artifacts"
  | "browser"
  | "secrets"
  | "media"
  | "workspaceFiles"
  | "workspaceConnectors"
  | "workspaceAdmin"
  | "privacyFacts";

/** `read` reads installed Skills; `manage` also changes them. */
export type AgentSkillsCapability = "read" | "manage" | false;

export type AgentCapabilityToggles = {
  webSearch?: boolean | undefined;
  humanInput?: boolean | undefined;
  notifications?: boolean | undefined;
  skills?: AgentSkillsCapability | undefined;
  goals?: boolean | undefined;
  subagents?: boolean | undefined;
  knowledge?: boolean | undefined;
  schedules?: boolean | undefined;
  artifacts?: boolean | undefined;
  browser?: boolean | undefined;
  secrets?: boolean | undefined;
  media?: boolean | undefined;
  workspaceFiles?: boolean | undefined;
  workspaceConnectors?: boolean | undefined;
  workspaceAdmin?: boolean | undefined;
  privacyFacts?: boolean | undefined;
};

/**
 * `"all"`: everything this workspace offers (today's behavior). `"none"`: the
 * session's own tools plus essentials. An object starts from one and toggles.
 */
export type AgentCapabilities =
  | "all"
  | "none"
  | ({ from: "all" | "none" } & AgentCapabilityToggles);

export type AgentRenderer = "opengeni" | "markdown";

/** An organization agent's key, or its id (a UUID). */
export type OrgAgentRef = string;
/** `agent: { ref, ... }` on session create: an organization agent plus this chat's changes. */
export type OrgAgentSessionRequest = import("@opengeni/contracts").OrgAgentSessionRequestInput;
export type OrgAgentOverridesMode = "allow" | "reject";
/** The organization agent a chat runs (`Session.orgAgent`). */
export type SessionOrgAgent = import("@opengeni/contracts").SessionOrgAgent;

export type AgentConfigRequest = {
  capabilities?: AgentCapabilities | undefined;
  /** Replaces only Opengeni's identity lines (max 8,000 chars); null = default identity. */
  identity?: string | null | undefined;
  /** Alias of the session `instructions` field. */
  instructions?: string | undefined;
  renderer?: AgentRenderer | undefined;
  /**
   * How automatic chat titles are written, added after the title request's
   * fixed rules (max 8,000 chars), for example "If the messages have no clear
   * language, write the title in Norwegian bokmål."; null clears it.
   */
  titleInstructions?: string | null | undefined;
  /**
   * Lets the agent find and read, as conversation text only, every chat the
   * person its turn acts for can open (`sessions_list`, `session_events`). It
   * widens no other tool, route or scope. For an agent without the session
   * tools: refused while `subagents` is on. Off unless set.
   */
  readChats?: boolean | undefined;
  /** Vaults this session may use (input only); intersected with the parent's policy. */
  vaultPolicy?: VaultPolicy | undefined;
};

/** Which vaults a session or schedule may use (see `@opengeni/contracts` VaultPolicy). */
export type VaultPolicy = { mode: "all" } | { mode: "selected"; vaultIds: string[] };

export type WorkspaceAgentDefaults = {
  capabilities?: AgentCapabilities | undefined;
  /**
   * @deprecated Accepted but ignored: new chats no longer take a workspace
   * agent identity. Put standing guidance in workspace instructions, and give a
   * distinct agent its own identity through Agents or the per-chat
   * `agent.identity`.
   */
  identity?: string | null | undefined;
  renderer?: AgentRenderer | undefined;
};

export type ResolvedAgentCapabilities = {
  webSearch: boolean;
  humanInput: boolean;
  notifications: boolean;
  skills: AgentSkillsCapability;
  goals: boolean;
  subagents: boolean;
  knowledge: boolean;
  schedules: boolean;
  artifacts: boolean;
  browser: boolean;
  secrets: boolean;
  media: boolean;
  workspaceFiles: boolean;
  workspaceConnectors: boolean;
  workspaceAdmin: boolean;
  privacyFacts: boolean;
};

export type ResolvedAgentConfig = {
  version: 1;
  from: "all" | "none";
  capabilities: ResolvedAgentCapabilities;
  /** Capabilities wanted on but not offered by this deployment. */
  unavailable: AgentCapabilityId[];
  /** Why each unavailable capability is off; present whenever `unavailable` is non-empty. */
  unavailableReasons?: Partial<Record<AgentCapabilityId, string>> | undefined;
  identity: string | null;
  renderer: AgentRenderer;
  source:
    | "request"
    | "workspace_default"
    | "deployment_default"
    | "inherited"
    | "legacy_conversion";
  /** The host's title instructions; absent when none are set. */
  titleInstructions?: string | undefined;
  /** Present only when the agent may read the person's other chats. */
  readChats?: true | undefined;
};

export type AgentEffectiveTools = {
  capabilities: ResolvedAgentCapabilities;
  unavailable: AgentCapabilityId[];
  /** False until exact runtime media adapters (including credential identity) are resolved. */
  mediaToolsKnown?: boolean | undefined;
  tools: Array<{
    name: string;
    capability: AgentCapabilityId | "runtime" | "sandbox" | "product";
    source: "first_party" | "runtime" | "hosted" | "sandbox" | "mcp";
    visibility?: "upfront" | "search" | undefined;
  }>;
  mcpServers: Array<{
    id: string;
    capability: AgentCapabilityId | "runtime" | "product";
    toolsKnown: boolean;
  }>;
};

/**
 * `PUT .../sessions/:id/skills`. Replaces every Skill the session carries
 * itself; an empty list removes them all.
 */
export type UpdateSessionSkillsRequest = {
  skills: SessionSkillInput[];
  /** The session's current `toolPolicyVersion` (shared CAS). */
  expectedVersion: number;
};

/**
 * `POST .../sessions/:id/resources/remove`. Removes attached repositories from
 * the session and its child sessions. Access ends on the next Git or GitHub
 * call; the next turn removes the repository folders. Repositories that are
 * not attached are ignored.
 */
export type RemoveSessionResourcesRequest = {
  resources: Array<{ kind: "repository"; uri: string }>;
};

/** One repository removed from a session (`Session.removedRepositories`). */
export type SessionRemovedRepository = {
  id: string;
  resource: RepositoryResourceRef;
  removedAt: string;
  /** True until the next turn has removed the folder from the sandbox. */
  sandboxCleanupPending: boolean;
};

/** `PUT .../sessions/:id/agent`. Omitted agent fields keep their current values. */
export type UpdateSessionAgentRequest = {
  agent: AgentConfigRequest;
  /** The session's current `toolPolicyVersion` (shared CAS). */
  expectedVersion: number;
};

export type ClientAgentConfig = {
  /** @deprecated Agent configuration is always on; current servers always report `true`. */
  enabled: boolean;
  /** @deprecated Omitted `agent` always resolves `{ capabilities: "all" }`; always `true`. */
  defaultForNewSessions: boolean;
  capabilities: Array<{
    id: AgentCapabilityId;
    available: boolean;
    reason?: string | undefined;
    /** `region_restricted` when EU-only inference switched it off ("Not supported in EU"). */
    code?: FeatureUnavailableReason | undefined;
  }>;
};

/** `error.details.code` of a 422 agent-configuration failure. */
export type AgentConfigErrorCode =
  | "agent_capability_unavailable"
  | "agent_config_conflict"
  | "agent_config_widening"
  /** Returned only by older servers that predate always-on agent configuration. */
  | "agent_config_not_enabled";
export type {
  ToolActionReview,
  ToolReviewDetailsPage,
  ToolReviewStatus,
} from "@opengeni/contracts";
