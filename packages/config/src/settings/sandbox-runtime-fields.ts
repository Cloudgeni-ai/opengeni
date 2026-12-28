import { z } from "zod";
import {
  SANDBOX_ARCHIVE_RETIREMENT_DEFAULT_MIN_AGE_MS,
  SANDBOX_ARCHIVE_RETIREMENT_DEFAULT_QUARANTINE_MS,
  SANDBOX_ARCHIVE_RETIREMENT_MIN_AGE_FLOOR_MS,
  SANDBOX_ARCHIVE_RETIREMENT_QUARANTINE_FLOOR_MS,
  SANDBOX_SNAPSHOT_MAX_TIMEOUT_MS,
  sandboxArchiveRetirementModes,
} from "../sandbox/lifecycle-bounds";
import { EnvBoolean } from "./env-values";

export const sandboxRuntimeFields = {
  // --- sandbox ownership inversion (P1.2 rollout flag, default OFF) ---
  // The keystone flag for the stateless resume-by-id model. When FALSE the
  // agent-turn path is BYTE-FOR-BYTE today's build-and-discard behavior (no
  // lease acquire, no resume-by-id, no non-owned injection). When TRUE the turn
  // activity acquires the group lease, resumes the one box by id from the lease
  // envelope, injects it as a NON-OWNED RunConfig session (the SDK never reaps
  // it — the proven keystone), and releases the holder in finally. Uses
  // EnvBoolean (NOT z.coerce.boolean(), which would coerce "false" -> true and
  // turn the flag ON the moment anyone set the env var to disable it).
  sandboxOwnershipEnabled: EnvBoolean.default(false),
  // --- standalone rig-verifier ownership rollout flag, default OFF ---
  // Rig verification creates a throwaway provider sandbox outside the normal
  // session-turn path. When enabled, that sandbox must first acquire the same
  // durable lease lifecycle used by session boxes so the global orphan sweep
  // recognizes its exact provider instance. Keep this separate from the general
  // sandboxOwnershipEnabled rollout: every reaper worker must understand verifier
  // leases before dispatch is enabled. When false the verifier fails closed before
  // provider create; it never falls back to the legacy unowned path.
  rigVerificationLeaseOwnershipEnabled: EnvBoolean.default(false),
  // --- lazy sandbox provisioning rollout flag, default OFF ---
  // Only effective when sandboxOwnershipEnabled is ALSO on (lazy provisioning is a
  // property of the owned path — the SDK never creates/resumes an injected session,
  // so we control when the box is established). When TRUE, a turn does NOT provision
  // its box at turn start: the lease acquire + resume-by-id + hooks + downloads +
  // heartbeat + recording are deferred to an in-process single-flight provisioner
  // that runs the FIRST time a sandbox op is dispatched (via the routing proxy's
  // resolveActiveBackend). A turn whose model never calls a sandbox-backed tool ends
  // with NO lease row and ZERO warm-seconds. When FALSE (or ownership off) the turn
  // provisions eagerly exactly as today — byte-for-byte. EnvBoolean (NOT
  // z.coerce.boolean(), which coerces "false" -> true and would turn the flag ON the
  // moment anyone set the env var to disable it).
  sandboxLazyProvisionEnabled: EnvBoolean.default(false),
  // --- bring-your-own-compute (selfhosted 11th backend) rollout flag, default OFF ---
  // The keystone flag for the whole selfhosted feature (the enrollment device-flow,
  // the NATS control plane, the relay stream tier). When FALSE the enrollment routes
  // 404 (invisible — the surface does not exist for this deployment) and the
  // selfhosted backend is inert; boot is unaffected. EnvBoolean (NOT
  // z.coerce.boolean(), which coerces "false" -> true). Flipped per-environment via
  // the deploy-staging IaC secret/configmap pattern.
  sandboxSelfhostedEnabled: EnvBoolean.default(false),
  // Workspace AWS role run credentials (docs/credentials.md#aws-iam-roles):
  // the worker assumes a workspace admin's configured IAM role with its own
  // AWS identity and gives agent commands short-lived credentials. Off unless
  // the operator opts in, because the worker's identity then signs AssumeRole
  // for any role an admin names.
  awsRoleCredentialsEnabled: EnvBoolean.default(false),
  // In-chat app actions (admin_action_call without full access): a change
  // waits for the person's confirmation in the chat, but only when they sent
  // the message signed in to this app itself (its managed or local sign-in).
  // Every other accepted person sign-in is delegated: an embed's host-issued
  // token, an external user, or any other integration's person token. There
  // someone else vouches for who the person is, so the route only reads.
  // Turning this on lets every delegated sign-in confirm changes too (not only
  // embeds); do it only when every issuer of such tokens maps each user to the
  // right member. EnvBoolean (NOT z.coerce.boolean(), which coerces "false"
  // -> true).
  delegatedSignInAppActionChangesEnabled: EnvBoolean.default(false),
  // The HMAC secret the control plane signs the enrollment bearer credential with
  // (the `oge_` envelope the agent presents back to the control plane). Optional:
  // when ABSENT and sandboxSelfhostedEnabled is on, the poll route reports the
  // credential plane disabled (graceful degrade, mirrors streamTokenSecret). NEVER
  // logged. Lives in the opengeni-runtime secret (Helm-clobbered configmap avoided).
  enrollmentSigningSecret: z.string().optional(),
  // Connect-info the EnrollmentCredentials hand the agent: the NATS server URL(s)
  // the agent dials for the control plane, and the relay edge base URL for streams.
  // The per-workspace NATS Account creds binding is infra-deferred (M4/relay
  // milestone) — the poll returns these endpoints + a placeholder creds field.
  selfhostedNatsUrl: z.string().optional(),
  selfhostedRelayUrl: z.string().optional(),
  // The HMAC secret the control plane signs the agent's relay PRODUCER token with
  // (the `ogr_` envelope threaded into EnrollmentCredentials.relayToken; M8b/design
  // §10.5). The relay verifies the producer token with the SAME secret. Optional:
  // when ABSENT the poll returns an empty relayToken (graceful degrade — the stream
  // plane is simply unavailable until configured). Falls back to streamTokenSecret /
  // delegationSecret (same HMAC family) so a deployment with a stream-token secret
  // needs no second one. NEVER logged. Lives in the opengeni-runtime secret.
  selfhostedRelayTokenSecret: z.string().optional(),
  // The minisign PUBLIC key the agent pins for self-update verification (handed to
  // the agent in EnrollmentCredentials; the SECRET key lives only in CI).
  agentUpdatePublicKey: z.string().optional(),
  // --- NATS auth-callout tenancy boundary (bring-your-own-compute M-AUTH; design
  //     §10.1 NATS Accounts per workspace + §17 the isolation smoke) -------------
  // nats-server is configured with AUTH CALLOUT: an external agent connects
  // presenting its `oge_` enrollment bearer as the connect auth-token; the server
  // issues an authorization request on $SYS.REQ.USER.AUTH to our responder, which
  // validates the bearer, claims one daemon generation, and returns a SIGNED NATS
  // user JWT scoped to that exact process subtree, answering requests only through
  // a one-reply response permission. The exact scope
  // provides both workspace isolation and single-daemon routing authority. These
  // are deployment-level secrets in the opengeni-runtime secret
  // (Helm-clobbered configmap avoided), all OPTIONAL: when the callout plane is not
  // configured the responder simply does not start (selfhosted agents cannot
  // connect — graceful, never a boot-fail).
  //
  // The callout account SIGNING SEED (`SA...`). Both the user JWT and the
  // authorization-response JWT are signed by this account key; its public key
  // (`A...`) is the `auth_callout.issuer` in the server config. NEVER logged.
  selfhostedNatsCalloutAccountSeed: z.string().optional(),
  // The TARGET ACCOUNT NAME the minted user is placed into (the server-config-mode
  // `auth_callout.account`, e.g. "APP"). The responder writes it as the minted user
  // JWT `aud` so nats-server binds the agent to this account — the SAME account the
  // API and workers connect into, so exact process request/reply
  // routes. Optional; resolveNatsCalloutConfig defaults it to "APP".
  selfhostedNatsCalloutAccountName: z.string().optional(),
  // The callout RESPONDER's own NATS login (one of the `auth_callout.auth_users`
  // in the AUTH account) — the responder connects with this to subscribe
  // $SYS.REQ.USER.AUTH. Username/password.
  selfhostedNatsCalloutUser: z.string().optional(),
  selfhostedNatsCalloutPassword: z.string().optional(),
  // The responder's curve seed (`SX...`) when nats-server runs auth callout with
  // an `xkey`: authorization requests (which carry agent bearers) and responses
  // are sealed to it. Its public key (`X...`) is the server's `auth_callout.xkey`.
  // Optional: without it the responder answers only unencrypted requests. NEVER logged.
  selfhostedNatsCalloutXkeySeed: z.string().optional(),
  // The shared control-plane login of releases before per-component NATS users.
  // Still read as the fallback for any component whose own login below is unset,
  // so a deployment keeps working until it adds the per-component logins.
  selfhostedNatsControlUser: z.string().optional(),
  selfhostedNatsControlPassword: z.string().optional(),
  // Per-component NATS logins (packages/events/src/nats-permissions.ts lists what
  // each may publish and subscribe). The API and the workers each sign in as their
  // own user; the artifact outbox dispatcher reads its own in getArtifactOutboxSettings.
  natsApiUser: z.string().optional(),
  natsApiPassword: z.string().optional(),
  natsWorkerUser: z.string().optional(),
  natsWorkerPassword: z.string().optional(),
  // The Ed25519 private key (PKCS#8 PEM, or its base64 body) the API and workers sign Connected
  // Machine control requests with. Agents verify the signature once
  // selfhostedControlSignaturesEnforced hands them the verification key. NEVER logged.
  selfhostedControlSigningKey: z.string().optional(),
  // Hand agents the control verification key at enrollment and credential
  // renewal, so they refuse unsigned control requests. Turn on only once every
  // API and worker process signs (it holds the signing key above).
  selfhostedControlSignaturesEnforced: EnvBoolean.default(false),
  // --- selfhosted (Connected Machine) control/exec op deadlines ---------------
  // CONTROL ops (ping / fs / git / desktop / pty) keep a short request timeout so
  // liveness failures surface promptly. EXEC duration is a different concern: by
  // default it is unbounded (0), exactly like a command launched by an unrestricted
  // local agent. The op-stream transport keeps control liveness, replay, and explicit
  // cancellation independent of command duration. A deployment may opt into a hard
  // process deadline by setting a positive value; 0 never schedules a process kill.
  // Knobs: OPENGENI_SANDBOX_SELFHOSTED_EXEC_TIMEOUT_MS (default 0 = none) and
  // OPENGENI_SANDBOX_SELFHOSTED_CONTROL_TIMEOUT_MS (default 30s).
  sandboxSelfhostedExecTimeoutMs: z.coerce.number().int().nonnegative().default(0),
  sandboxSelfhostedControlTimeoutMs: z.coerce.number().int().positive().default(30_000),
  // --- sandbox lease cadences (cadence invariant validated at boot below) ---
  // reaperPeriod < viewerHolderTTL, and reaperPeriod + idleGrace < the EFFECTIVE
  // box idle timeout (effectiveModalIdleTimeoutSeconds, which defaults to the hard
  // modalTimeoutSeconds). No keep-alive loop: between turns the box survives on its
  // idle timeout — which we pin high enough (via the idle-timeout default) that
  // Opengeni's reaper, not Modal's idle-reap, governs teardown so /workspace is
  // snapshotted before the box dies (sandbox-file-persistence).
  sandboxLeaseReaperPeriodMs: z.coerce.number().int().positive().default(30_000),
  // Retirement of workspace archive tars nothing references any more
  // (docs/workspace-archive-storage.md, "Retiring unreferenced archives"). The
  // reaper pass lists the archive prefix: `off` (default) does nothing,
  // `preview` records unreferenced archives in the quarantine ledger and never
  // deletes, `enforce` also deletes the ones unreferenced for the whole
  // quarantine. The minimum age keeps the sweep away from objects that could
  // still be published.
  sandboxArchiveRetirement: z.enum(sandboxArchiveRetirementModes).default("off"),
  sandboxArchiveRetirementMinAgeMs: z.coerce
    .number()
    .int()
    .min(SANDBOX_ARCHIVE_RETIREMENT_MIN_AGE_FLOOR_MS)
    .default(SANDBOX_ARCHIVE_RETIREMENT_DEFAULT_MIN_AGE_MS),
  sandboxArchiveRetirementQuarantineMs: z.coerce
    .number()
    .int()
    .min(SANDBOX_ARCHIVE_RETIREMENT_QUARANTINE_FLOOR_MS)
    .default(SANDBOX_ARCHIVE_RETIREMENT_DEFAULT_QUARANTINE_MS),
  sandboxViewerHolderTtlMs: z.coerce.number().int().positive().default(90_000),
  // Viewer-only idle drain. A viewer holder (an open session page heartbeating
  // the desktop/terminal/files planes) keeps its box warm for as long as
  // heartbeats arrive. When every holder of a warm box is a viewer, no session
  // of its sandbox group has an open turn, and for this long there was no
  // reported viewer interaction, viewer attach, message or turn, the reaper
  // releases those viewers and drains the box through the ordinary drain
  // (workspace saved, box stopped). A viewer that comes back re-attaches and
  // the box resumes. Clients that do not report interaction fall back to the
  // attach time and session activity. Host-provisioned (`embedded`) and
  // `enterprise` organizations are exempt. Default 30min; 0 disables.
  // Knob: OPENGENI_SANDBOX_VIEWER_IDLE_DRAIN_MS.
  sandboxViewerIdleDrainMs: z.coerce.number().int().nonnegative().default(1_800_000),
  // A BrowserSession controller refreshes its durable resource and exact
  // interaction lease holder together. This longer crash horizon tolerates API
  // replacement while still releasing a placement whose controller died.
  sandboxInteractionHolderTtlMs: z.coerce.number().int().positive().default(180_000),
  // The DRAIN grace: how long a refcount-0 (draining) lease stays WARM before the
  // reaper resume-by-ids the box and terminates it. This is the cost-vs-snappiness
  // dial — when the user navigates away the box keeps refcount 0, but it survives
  // this whole window so a "glanced away then came back" re-arms the SAME warm box
  // (acquireLease re-arms draining->warm; the reaper's BEFORE-terminate re-read
  // skips a re-armed box). Default 1min: a box restores from its workspace
  // snapshot when the next turn comes later, so a long warm tail mostly bills an
  // idle box. Raise it to trade warm cost for warm resumes after longer pauses.
  // getSettings caps the default at half a shorter configured Modal lifetime so
  // the entire reaper window always fits. Knob: OPENGENI_SANDBOX_IDLE_GRACE_MS.
  sandboxIdleGraceMs: z.coerce.number().int().positive().default(60_000),
  // Idle command containment. A legacy retained background command (a dev
  // server, a command whose output is still draining, a stopped command the
  // provider no longer answers for) keeps its box warm through a non-expiring
  // process holder, so the zero-holder drain never runs and the box would stay
  // up until the provider deadline kills it uncaptured. Once every session of
  // the sandbox group has been unused this long - no open turn or pending
  // request, no held wait_for_input, no other holder or writer, measured from
  // durable turn/holder/admission facts - the reaper checkpoints the workspace,
  // stops the box and settles those commands `lost` with reason
  // `idle_containment`. Default 30min: well above the idle
  // grace, so a lease that is only waiting for a "glanced away" user is
  // never contained earlier than an idle lease would drain, and well inside
  // the 1h provider-deadline rotation lead, so an idle box is saved long before
  // the deadline path has to act. Set 0 to disable new idle enrollments without
  // disabling provider-deadline containment or cancelling an enrolled drain.
  // A positive window must exceed OPENGENI_SANDBOX_IDLE_GRACE_MS;
  // an explicit positive value must also stay below OPENGENI_SANDBOX_ROTATION_LEAD_MS,
  // and with an explicit OPENGENI_MODAL_IDLE_TIMEOUT_SECONDS the reaper period
  // plus this window plus the drain capture budget must fit before it.
  // getSettings derives the unset default between those two for short-lived
  // provider lifetimes. Knob: OPENGENI_SANDBOX_IDLE_COMMAND_CONTAINMENT_MS.
  sandboxIdleCommandContainmentMs: z.coerce
    .number()
    .int()
    .nonnegative()
    .optional()
    .transform((value) => (value === 0 ? undefined : value)),
  // MID-SESSION /workspace snapshot cadence (sandbox-file-persistence). The
  // reaper's drain-persist only protects boxes the reaper itself kills; a box
  // that dies any other way (Modal's hard creation-time timeout on a session
  // busy past it, provider OOM/infra death) loses everything since the last
  // clean drain. While a turn holds the box, the turn heartbeat and turn-end
  // both take a snapshot when at least this interval has passed since the last
  // one (same epoch-fenced fold-onto-lease seam as the drain), bounding the
  // worst-case loss of ANY unclean box death to this window. 0 disables.
  // Knob: OPENGENI_SANDBOX_SNAPSHOT_INTERVAL_MS. Default 15min.
  sandboxSnapshotIntervalMs: z.coerce.number().int().min(0).default(900_000),
  // Maximum time a best-effort /workspace snapshot capture may hold turn/reaper
  // cleanup. A hung provider snapshot must never pin a lease holder, block
  // graceful shutdown, or become permission to GC an older archive. Timeout is
  // treated exactly like a failed best-effort snapshot. Knob:
  // OPENGENI_SANDBOX_SNAPSHOT_TIMEOUT_MS. Default 60s.
  sandboxSnapshotTimeoutMs: z.coerce
    .number()
    .int()
    .positive()
    .max(SANDBOX_SNAPSHOT_MAX_TIMEOUT_MS)
    .default(60_000),
  // A zero-holder drain may need substantially longer than a best-effort
  // mid-turn/turn-end snapshot for a very large workspace. Keep that provider
  // budget independent so increasing drain recovery headroom cannot pin an
  // ordinary turn finalizer for the same duration. Unset preserves the legacy
  // single-budget behavior. Knob:
  // OPENGENI_SANDBOX_DRAIN_SNAPSHOT_TIMEOUT_MS.
  sandboxDrainSnapshotTimeoutMs: z.coerce
    .number()
    .int()
    .positive()
    .max(SANDBOX_SNAPSHOT_MAX_TIMEOUT_MS)
    .optional(),
  // Hard provider-side timeout of a zero-holder drain snapshot. It is separate
  // from the drain WAIT above: the wait only bounds how long one reaper attempt
  // waits before retrying, while the snapshot itself keeps running and
  // publishes late under its claim. When both were the same value, a
  // workspace whose snapshot needed longer than the wait could never finish
  // and the box stayed draining until the provider deadline. The effective
  // value is never below the drain wait. Knob:
  // OPENGENI_SANDBOX_DRAIN_PROVIDER_SNAPSHOT_TIMEOUT_MS. Default 10min.
  sandboxDrainProviderSnapshotTimeoutMs: z.coerce
    .number()
    .int()
    .positive()
    .max(SANDBOX_SNAPSHOT_MAX_TIMEOUT_MS)
    .default(600_000),
  // Begin a controlled snapshot/quiesce/drain/rematerialize transition this far
  // ahead of a finite provider deadline. Modal's 24h creation clock cannot be
  // extended; the logical sandbox outlives it by moving to one successor box.
  // getSettings derives the actual default as min(1h, half the configured
  // provider lifetime) so short-lived test/canary boxes remain bootable without
  // an extra coupled environment override. An explicit value may be larger when
  // an operator deliberately wants more rotation headroom; the boot invariant
  // still requires it to remain below the provider lifetime.
  sandboxRotationLeadMs: z.coerce.number().int().positive().default(3_600_000),
  // Bound provider-deadline rotation admission independently of execution.
  // Every admitted box receives its own durable drain child; the control worker
  // limits provider I/O to 32 concurrent activities. Matching that bound avoids
  // both the old one-box-per-tick deadline backlog and an unbounded provider/API
  // burst. Operators may tune this for a differently-sized worker pool.
  sandboxRotationBatchSize: z.coerce.number().int().positive().max(500).default(32),
  // expires_at refresh window for a held lease (>> the turn 10s heartbeat so a
  // single missed heartbeat never TTL-reaps a live turn). The warming TTL is the
  // window a cold->warming spawner has to commit warm before a reaper resets it.
  sandboxLeaseTtlMs: z.coerce.number().int().positive().default(90_000),
  sandboxLeaseWarmingTtlMs: z.coerce.number().int().positive().default(120_000),
  // Overall user-facing budget for warming a sandbox lease. Unlike the lease TTL
  // (a liveness/reaper cadence), this bounds how long one turn waits for capacity
  // or provider creation before surfacing a clear turn.failed error.
  sandboxWarmingTimeoutMs: z.coerce.number().int().positive().default(600_000),
  // Hard limit on one API-direct sandbox operation (Files, Git, Terminal,
  // Browser, Computer), counted from when it starts its provider work. Past it
  // the request answers 503 and gives up its lease holder, so a provider that
  // stops answering can never hold a sandbox indefinitely. Above the bounded
  // steps a direct operation runs (terminal exec at most 120 s; Browser and
  // Computer actions at most 20 minutes). File transfers and browser state
  // transfers extend it to their own limits. At most 2^31-1 ms (the timer
  // limit).
  sandboxDirectOperationDeadlineMs: z.coerce
    .number()
    .int()
    .positive()
    .max(2_147_483_647)
    .default(1_800_000),
  // How long consecutive provider failures must last before an API-direct
  // operation stops on them (once there are at least 10). A shorter outage,
  // which a terminal command's own wait is built to ride out, never stops it.
  sandboxDirectOperationFailureWindowMs: z.coerce
    .number()
    .int()
    .nonnegative()
    .max(2_147_483_647)
    .default(120_000),
  // Request-scoped workspace control-prefix budget: how long one HTTP-originated
  // session/workspace mutation (Send, Steer, Pause/Resume/Cancel, queue
  // move/edit/delete, composer draft, settings narrowing, quiescent tree
  // deletion) may wait to enter the fair `workspace_inference_controls` prefix
  // before failing with the retryable 503 `WORKSPACE_CONTROL_BUSY`. Worker
  // settlement and claims never use it. The API installs the validated value
  // into @opengeni/db once at app construction; nothing reads the env per
  // request. Env: OPENGENI_WORKSPACE_CONTROL_LOCK_TIMEOUT_MS. Default 20 s.
  workspaceControlLockTimeoutMs: z.coerce
    .number({
      message: "OPENGENI_WORKSPACE_CONTROL_LOCK_TIMEOUT_MS must be a positive integer (ms)",
    })
    .int("OPENGENI_WORKSPACE_CONTROL_LOCK_TIMEOUT_MS must be a positive integer (ms)")
    .positive("OPENGENI_WORKSPACE_CONTROL_LOCK_TIMEOUT_MS must be a positive integer (ms)")
    .default(20_000),
  // Rig setup-script budget (M3): the wall-clock timeout the rig-setup lifecycle
  // hook runs its script under, distinct from the 120s per-command lifecycle
  // default (a rig may compile/install heavy tooling on first cold create).
  // Env: OPENGENI_RIG_SETUP_TIMEOUT_MS. Default 10min.
  rigSetupTimeoutMs: z.coerce.number().int().positive().default(600_000),
  // Provider budget for the one filesystem snapshot that turns a verified
  // Sandbox Environment into its prebuilt image. A whole set-up filesystem
  // takes much longer to snapshot than a turn's best-effort workspace save, so
  // it does not share OPENGENI_SANDBOX_SNAPSHOT_TIMEOUT_MS. Keep it well inside
  // the 15-minute verification activity (setup, the snapshot and the cold
  // boot check share it), so it is capped at 10 minutes. Env:
  // OPENGENI_RIG_PROVIDER_IMAGE_SNAPSHOT_TIMEOUT_MS. Default 5min.
  rigProviderImageSnapshotTimeoutMs: z.coerce
    .number()
    .int()
    .positive()
    .max(600_000)
    .default(300_000),
  // --- sandbox warm-time billing (P2.1) ---
  // Per-backend warm rate (usd_micros/sec), like modelPricingJson: an empty {}
  // means warm-cost is not debited (warm-seconds are still metered for audit).
  // Shape: { "modal": 5, "runloop": 4, ... }. Backends absent here meter
  // warm-seconds but accrue NO warm_cost / debit (rate 0).
  sandboxWarmRateMicrosPerSecondJson: z.string().default("{}"),
  sandboxWarmBillingMode: z.enum(["usage_only", "shadow", "credits"]).default("usage_only"),
  // Per-workspace warm cap (cumulative warm-seconds since the start of the UTC
  // month, summed over sandbox.warm_seconds). 0 = unbounded. A workspace over the
  // cap force-drains its VIEWER-ONLY boxes (guarded AND turn_holders=0 — a paying
  // turn is never killed); the reaper then stop()s at refcount 0.
  sandboxMaxWarmSecondsPerWorkspace: z.coerce.number().int().nonnegative().default(0),
  // Most sandboxes one workspace may keep warm with only a viewer attached (no
  // turn holder). Opening a desktop, terminal or file editor starts a box and a
  // heartbeating viewer keeps it running indefinitely; this bounds that free
  // compute per workspace. Boxes a turn holds never count. 0 = unbounded.
  sandboxMaxViewerOnlyBoxesPerWorkspace: z.coerce.number().int().nonnegative().default(3),
  // Organization-wide sandbox limits by subscription plan (see
  // parseSandboxPlanLimitsJson). Empty = DEFAULT_SANDBOX_PLAN_LIMITS (without
  // subscription plans, DEFAULT_SANDBOX_PLAN_LIMITS_WITHOUT_SUBSCRIPTION_PLANS);
  // "{}" = none.
  sandboxPlanLimitsJson: z.string().default(""),
  // Fleet-wide bounds on unpaid sandbox compute (see
  // parseSandboxFleetLimitsJson). Empty = DEFAULT_SANDBOX_FLEET_LIMITS.
  sandboxFleetLimitsJson: z.string().default(""),
  sandboxPreparationProfiles: z.string().default("none"),
  sandboxEnvAllowlist: z.string().default(""),
  // Comma-separated image references a workspace may select as its default
  // sandbox image. Empty keeps every workspace on the deployment image.
  sandboxImageAllowlist: z.string().default(""),
};
