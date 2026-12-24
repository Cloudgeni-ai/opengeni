import { z } from "zod";
import * as primitives from "../primitives";
import { ResourceAuthorityScope } from "../access/roles";
import { defineSchema } from "../define-schema";
import { EnrollTokenScope } from "./enroll-tokens";

// =============================================================================
// Bring-your-own-compute (M5) — enrollment device-flow HTTP contract.
//
// The HTTP shapes mirror the @opengeni/agent-proto device-flow messages
// (DeviceAuthStart*, DeviceAuthPoll*, EnrollmentCredentials) so the Rust agent's
// `enroll` command (which runs the flow over HTTP before it has NATS creds)
// decodes the SAME field names (the proto's ts-proto JSON is camelCase). The
// request bodies additionally carry the consent-relevant fields the design brief
// mandates (the agent ed25519 pubkey + can-offer-display + requests-screen-control).
// =============================================================================

export const EnrollmentOs = /* @__PURE__ */ defineSchema(() =>
  z.enum(["linux", "macos", "windows"]),
);

export type EnrollmentOs = z.infer<typeof EnrollmentOs>;

export const EnrollmentArch = /* @__PURE__ */ defineSchema(() => z.enum(["x86_64", "aarch64"]));

export type EnrollmentArch = z.infer<typeof EnrollmentArch>;

// POST /enrollments/device/start (agent-side, unauthenticated-at-the-user-level,
// rate-limited). The agent presents its ed25519 public key + os/arch + the
// requested whole-machine exposure + whether it can offer a display + whether it
// requests screen control.
export const DeviceEnrollmentStartRequest = /* @__PURE__ */ defineSchema(() =>
  z.object({
    // The agent's ed25519 public key (the machine identity the enrollment binds to).
    publicKey: z.string().min(1).max(1024),
    os: EnrollmentOs.default("linux"),
    arch: EnrollmentArch.default("x86_64"),
    // Human-friendly machine name (hostname by default).
    machineName: z.string().min(1).max(256).optional(),
    // v1 only supports whole-machine; kept explicit so the consent is recorded.
    exposure: z.literal("whole-machine").default("whole-machine"),
    // The agent can offer a display (a real screen / Xvfb is available).
    canOfferDisplay: primitives.boolean.default(false),
    // The agent requests screen control (computer-use); the user's allow_screen_control
    // at approve is the AUTHORITATIVE consent.
    requestsScreenControl: primitives.boolean.default(false),
    // The workspace this machine is enrolling into. The agent is told this at install
    // (the user picks the workspace, or the install/enroll token carries it). The user
    // who approves must hold a grant in THIS workspace — that binding is what makes
    // the (user-unauthenticated) start safe: it cannot grant access to a workspace no
    // authorized user later approves in.
    workspaceId: primitives.uuid,
  }),
);

export type DeviceEnrollmentStartRequest = z.infer<typeof DeviceEnrollmentStartRequest>;

// The DeviceAuthStart response (field names match the proto's JSON).
export const DeviceEnrollmentStartResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    deviceCode: primitives.string,
    userCode: primitives.string,
    verificationUri: primitives.string,
    verificationUriComplete: primitives.string,
    intervalSeconds: primitives.positiveInteger,
    expiresInSeconds: primitives.positiveInteger,
  }),
);

export type DeviceEnrollmentStartResponse = z.infer<typeof DeviceEnrollmentStartResponse>;

// POST /enrollments/device/approve (USER-authenticated, workspace-gated). The
// LOUD CONSENT step. whole-machine is mandatory (implicit); screen-control is
// opt-in per allow_screen_control.
export const DeviceEnrollmentApproveRequest = /* @__PURE__ */ defineSchema(() =>
  z.object({
    userCode: z.string().min(1).max(64),
    allowScreenControl: primitives.boolean.default(false),
    // Human-approved machines are private by default. Workspace/organization
    // publication is an explicit consent choice at this same loud boundary.
    scope: ResourceAuthorityScope.default("user"),
  }),
);

export type DeviceEnrollmentApproveRequest = z.infer<typeof DeviceEnrollmentApproveRequest>;

// Machine-authenticated renewal: possession of a bearer alone is insufficient.
// The existing install key signs this exact, bounded request. No consent/scope
// fields are accepted; the server retains the current enrollment authority.
export const RenewEnrollmentRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      bearer: z.string().min(1).max(4096),
      signedAt: primitives.positiveInteger,
      signature: z.string().min(1).max(128),
    })
    .strict(),
);

export type RenewEnrollmentRequest = z.infer<typeof RenewEnrollmentRequest>;

export function enrollmentRenewalProof(bearer: string, signedAt: number): string {
  return `opengeni:enrollment-renew:v1\n${signedAt}\n${bearer}`;
}

/** POST /v1/enrollments/remove: the same signed install-key proof as renewal,
 * with its own domain so a renewal signature can never remove a machine. */
export const RemoveOwnEnrollmentRequest = RenewEnrollmentRequest;

export type RemoveOwnEnrollmentRequest = RenewEnrollmentRequest;

export function enrollmentRemovalProof(bearer: string, signedAt: number): string {
  return `opengeni:enrollment-remove:v1\n${signedAt}\n${bearer}`;
}

/** What an uninstalling machine learns about its own removal: no session
 * details, only the outcome and what the person should do. */
export const RemoveOwnEnrollmentResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    outcome: z.enum(["removed", "already_removed", "blocked"]),
    code: primitives.nullableString,
    message: primitives.string,
    action: primitives.string,
  }),
);

export type RemoveOwnEnrollmentResponse = z.infer<typeof RemoveOwnEnrollmentResponse>;

export const DeviceEnrollmentApproveResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    approved: primitives.boolean,
    enrollmentId: primitives.uuid,
    sandboxId: primitives.uuid,
    allowScreenControl: primitives.boolean,
  }),
);

export type DeviceEnrollmentApproveResponse = z.infer<typeof DeviceEnrollmentApproveResponse>;

// POST /enrollments/device/poll (agent-side). The poll state machine.
export const DeviceEnrollmentPollRequest = /* @__PURE__ */ defineSchema(() =>
  z.object({
    deviceCode: z.string().min(1).max(256),
  }),
);

export type DeviceEnrollmentPollRequest = z.infer<typeof DeviceEnrollmentPollRequest>;

export const DeviceEnrollmentState = /* @__PURE__ */ defineSchema(() =>
  z.enum(["pending", "authorized", "denied", "expired", "disabled"]),
);

export type DeviceEnrollmentState = z.infer<typeof DeviceEnrollmentState>;

// The EnrollmentCredentials (field names match the proto's JSON). natsAccountCreds
// is a PLACEHOLDER — the real per-workspace NATS Account creds binding is
// infra-deferred (M4/relay); the bearer + subjectPrefix are the application-tier
// identity the agent presents today.
export const EnrollmentCredentialsResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    agentId: primitives.uuid,
    workspaceId: primitives.uuid,
    // The signed bearer the agent presents to the control plane (the `oge_` token).
    bearer: primitives.string,
    // The Account-scoped control-plane subject prefix the agent subscribes to:
    // agent.<workspaceId>.<agentId>.
    subjectPrefix: primitives.string,
    // Connect info for the control plane + stream relay (may be empty when not yet
    // configured for this deployment — the agent surfaces "control plane unconfigured").
    natsUrls: z.array(primitives.string),
    relayUrl: primitives.string,
    // The agent's PRODUCER token for the relay edge (the `ogr_` token; M8b). Presented
    // as StreamOpen.token when the agent registers a pty/desktop channel; the relay
    // verifies it then pairs the producer with the viewer (whose `ogs_` token the
    // relay also verifies). Empty when the relay-token plane is unconfigured for this
    // deployment (graceful degrade — the agent then presents an empty token the relay
    // rejects, surfacing the gap loudly rather than silently producing a dead stream).
    relayToken: primitives.string,
    // VESTIGIAL (M-AUTH): there is no per-machine NATS Account creds file. The agent
    // presents the `bearer` above as the NATS connect AUTH-TOKEN; the server's
    // auth-callout responder validates it and mints a workspace-scoped user JWT. This
    // field echoes the bearer so a consumer reading it as the connect credential still
    // works; new consumers should read `bearer` directly.
    natsAccountCreds: primitives.string,
    // The minisign public key the agent pins for self-update verification.
    updatePublicKey: primitives.string,
    // Ed25519 keys (base64url, raw 32 bytes) control requests are signed with.
    // When present, the agent refuses control requests without a valid
    // signature from one of them. Absent while the deployment does not sign.
    controlVerificationKeys: z.array(primitives.string).optional(),
    consentedWholeMachine: primitives.boolean,
    consentedScreenControl: primitives.boolean,
  }),
);

export type EnrollmentCredentialsResponse = z.infer<typeof EnrollmentCredentialsResponse>;

export const DeviceEnrollmentPollResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    state: DeviceEnrollmentState,
    // Present only when state === "authorized".
    credentials: EnrollmentCredentialsResponse.optional(),
  }),
);

export type DeviceEnrollmentPollResponse = z.infer<typeof DeviceEnrollmentPollResponse>;

// GET /enrollments — a workspace's machines (the Machines dashboard surface).
export const EnrollmentSummary = /* @__PURE__ */ defineSchema(() =>
  z.object({
    id: primitives.uuid,
    scope: ResourceAuthorityScope,
    generation: primitives.positiveInteger,
    pubkey: primitives.string,
    exposure: z.literal("whole-machine"),
    hasDisplay: primitives.boolean,
    // Present (non-null) only when a display EXISTS but capture is blocked (macOS
    // Screen Recording / TCC not granted): a human, actionable reason so the UI can
    // show "display: capture not granted" instead of a bare "headless". null == capture
    // permitted OR genuinely headless.
    desktopUnavailableReason: z.string().nullish(),
    allowScreenControl: primitives.boolean,
    status: z.enum(["active", "revoked"]),
    os: EnrollmentOs,
    arch: primitives.string,
    lastSeenAt: primitives.nullableString,
    createdAt: primitives.string,
    revokedAt: primitives.nullableString,
  }),
);

export type EnrollmentSummary = z.infer<typeof EnrollmentSummary>;

export const ListEnrollmentsResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    enrollments: z.array(EnrollmentSummary),
  }),
);

export type ListEnrollmentsResponse = z.infer<typeof ListEnrollmentsResponse>;

export const RevokeEnrollmentResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    revoked: primitives.boolean,
    outcome: z.enum(["removed", "already_removed", "blocked"]),
    enrollmentId: primitives.uuid,
    machineName: primitives.nullableString,
    lastSeenAt: primitives.string.datetime({ offset: true }).nullable(),
    revokedAt: primitives.string.datetime({ offset: true }).nullable(),
    code: z
      .enum([
        "active_route",
        "active_commands",
        "machine_home",
        "active_lease",
        "recovery_pending",
        "not_selfhosted",
      ])
      .nullable(),
    message: primitives.string,
    action: primitives.string,
    dependentSessions: z.array(
      z.object({
        id: primitives.uuid,
        title: primitives.nullableString,
      }),
    ),
  }),
);

export type RevokeEnrollmentResponse = z.infer<typeof RevokeEnrollmentResponse>;

/** POST /v1/workspaces/:workspaceId/enrollments/:id/revoke body. */
export const RemoveEnrollmentRequest = /* @__PURE__ */ defineSchema(() =>
  z.object({
    expectedUpdatedAt: primitives.string.datetime({ offset: true }).optional(),
    idempotencyKey: primitives.string.trim().min(1).max(200).optional(),
  }),
);

export type RemoveEnrollmentRequest = z.infer<typeof RemoveEnrollmentRequest>;

// =============================================================================
// Enrollment UX (self-hosted enrollment UX, design 11): the click-Grant approve
// page lookup/deny + the headless enroll-token mint/exchange. These sit beside the
// device-flow contracts above and REUSE EnrollmentCredentialsResponse for the
// exchange's credential payload (identical shape to the poll authorized branch).
// =============================================================================

// POST /v1/enrollments/device/lookup (USER-authenticated, NO workspace in the
// path). The approve page (EnrollmentConsent) needs the machine details for a
// user_code WITHOUT consuming the request. The user_code is globally unique among
// pending rows; the route resolves its workspace, authorizes (enrollments:read),
// and returns the machine details — or 404 (never revealing cross-workspace
// existence) when the grant check fails or no live pending row matches.
export const DeviceEnrollmentLookupRequest = /* @__PURE__ */ defineSchema(() =>
  z.object({
    userCode: z.string().min(1).max(64),
  }),
);

export type DeviceEnrollmentLookupRequest = z.infer<typeof DeviceEnrollmentLookupRequest>;

// The presentational machine details the consent screen renders (a subset of the
// pending request — NO secrets, NO device_code).
export const DeviceEnrollmentLookupMachine = /* @__PURE__ */ defineSchema(() =>
  z.object({
    machineName: primitives.nullableString,
    os: EnrollmentOs,
    arch: primitives.string,
    canOfferDisplay: primitives.boolean,
    requestsScreenControl: primitives.boolean,
  }),
);

export type DeviceEnrollmentLookupMachine = z.infer<typeof DeviceEnrollmentLookupMachine>;

export const DeviceEnrollmentLookupResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    workspaceId: primitives.uuid,
    userCode: primitives.string,
    machine: DeviceEnrollmentLookupMachine,
    expiresAt: primitives.string,
  }),
);

export type DeviceEnrollmentLookupResponse = z.infer<typeof DeviceEnrollmentLookupResponse>;

// POST /v1/workspaces/:workspaceId/enrollments/device/deny (USER-authenticated,
// enrollments:manage). The explicit "no" at the approve page — mirrors approve.
export const DeviceEnrollmentDenyRequest = /* @__PURE__ */ defineSchema(() =>
  z.object({
    userCode: z.string().min(1).max(64),
  }),
);

export type DeviceEnrollmentDenyRequest = z.infer<typeof DeviceEnrollmentDenyRequest>;

export const DeviceEnrollmentDenyResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    denied: primitives.boolean,
  }),
);

export type DeviceEnrollmentDenyResponse = z.infer<typeof DeviceEnrollmentDenyResponse>;

// POST /v1/workspaces/:workspaceId/enrollments/token (USER-authenticated,
// enrollments:manage). Mints the short-TTL headless enroll token (the `oget_`
// token). allowScreenControl bakes the screen-control consent into the token.
// `scope: "user"` makes the machine the caller's own; it requires a verified
// person: someone signed in, or a credential acting as them (a personal API
// key, or an organization key or organization MCP client acting as that
// person). A key, service or agent acting as itself gets 422. Omitted keeps the
// original workspace-shared token for existing integrations, except that a
// signed-in teammate without enrollments:manage gets their own (`user`) token.
export const MintEnrollTokenRequest = /* @__PURE__ */ defineSchema(() =>
  z.object({
    allowScreenControl: primitives.boolean.default(false),
    scope: EnrollTokenScope.optional(),
  }),
);

export type MintEnrollTokenRequest = z.infer<typeof MintEnrollTokenRequest>;

export const MintEnrollTokenResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    // The `oget_` token. SECRET — the UI shows it once with a copy-now warning.
    token: primitives.string,
    expiresAt: primitives.string,
    expiresInSeconds: primitives.positiveInteger,
    // What the token grants, echoed so a client only shows a command that
    // matches the person's current choices.
    scope: EnrollTokenScope,
    allowScreenControl: primitives.boolean,
  }),
);

export type MintEnrollTokenResponse = z.infer<typeof MintEnrollTokenResponse>;

// POST /v1/enrollments/token/exchange (UNAUTHENTICATED — the token IS the auth).
// The agent presents the same identity fields it sends to device/start plus the
// enroll token. On a valid token the control plane performs the SAME finalize as
// approve and returns the IDENTICAL EnrollmentCredentialsResponse shape (so the
// agent's existing credential parsing is reused).
export const EnrollTokenExchangeRequest = /* @__PURE__ */ defineSchema(() =>
  z.object({
    // The `oget_` enroll token (the auth + the workspace/account/consent grant).
    token: primitives.nonEmptyString,
    // The agent's ed25519 public key (the machine identity the enrollment binds to).
    publicKey: z.string().min(1).max(1024),
    os: EnrollmentOs.default("linux"),
    arch: EnrollmentArch.default("x86_64"),
    machineName: z.string().min(1).max(256).optional(),
    // v1 only supports whole-machine; kept explicit so the consent is recorded.
    exposure: z.literal("whole-machine").default("whole-machine"),
    canOfferDisplay: primitives.boolean.default(false),
    // The agent's REQUEST; the token's allowScreenControl is the AUTHORITATIVE consent.
    requestsScreenControl: primitives.boolean.default(false),
  }),
);

export type EnrollTokenExchangeRequest = z.infer<typeof EnrollTokenExchangeRequest>;

// The exchange wraps the EXISTING EnrollmentCredentialsResponse — IDENTICAL to the
// poll authorized branch's `credentials` (NOT a redefined credential shape).
export const EnrollTokenExchangeResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    credentials: EnrollmentCredentialsResponse,
  }),
);

export type EnrollTokenExchangeResponse = z.infer<typeof EnrollTokenExchangeResponse>;
