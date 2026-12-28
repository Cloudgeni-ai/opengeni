import { z } from "zod";
import * as primitives from "../primitives";
import { CapabilityKind, CapabilitySource } from "../capabilities/catalog";
import { ToolAuthNeededReason } from "../connections/credentials-port";
import { McpConnectionResourceScopes } from "../connections/mcp-accounts";
import { defineSchema } from "../define-schema";
import { CustomMcpSetupRequest } from "../prepared-mcp-setup";
import { EnvironmentVariableName } from "../workspaces/environment-variables";

export const ToolAuthNeededPayload = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      serverId: primitives.nonEmptyString,
      /** Exact configured connector for recovery; serverId remains the execution route. */
      canonicalServerId: z.string().min(1).optional(),
      /** Scope of the exact failed account, not the canonical catalog default. */
      connectionSubjectScope: z.enum(["workspace", "subject"]).optional(),
      /** The failed account as people know it (its email address), for the card. */
      accountLabel: z.string().min(1).optional(),
      toolName: z.string().min(1).nullable().optional(),
      providerDomain: primitives.nonEmptyString,
      provider: z.string().min(1).max(128).optional(),
      // Embedded hosts may use an opaque connection identity; never assume an
      // Opengeni UUID on the public event wire.
      connectionId: z.string().min(1).nullable().optional(),
      /** The failed binding is owned by the embedding host, not Opengeni's connection broker. */
      authoritySource: z.literal("host").optional(),
      /**
       * Legacy-compatible reason. Host-owned event writers pin this to
       * unsupported_auth so a pre-host-authority browser cannot launch native
       * OAuth for the opaque id.
       */
      reason: ToolAuthNeededReason,
      /** Exact host recovery reason consumed by host-aware clients. */
      hostReason: ToolAuthNeededReason.optional(),
      /**
       * Exact account reason for clients that know it, beside the legacy-safe
       * `unsupported_auth`: the connected account cannot get the access this
       * tool needs (`scopes`), so no step-up is offered.
       */
      accountReason: z.literal("account_scope_fixed").optional(),
      scopes: z.array(primitives.nonEmptyString).optional(),
      resource: z.string().min(1).optional(),
      selectedResources: McpConnectionResourceScopes.optional(),
      authorizationUrl: z.string().url().optional(),
      subjectId: z.string().min(1).nullable().optional(),
      // A catalog recommendation is still a tool-level authorization condition:
      // the agent may describe and request it, but only the authenticated host UI
      // can start setup. Keeping this nested and optional preserves the established
      // auth-needed event for ordinary failed MCP calls.
      capability: z
        .object({
          id: z.string().min(1).max(512),
          name: z.string().min(1).max(256),
          kind: CapabilityKind,
          source: CapabilitySource,
          action: z.enum(["connect", "add_credentials", "enable"]),
          rationale: z.string().min(1).max(2000),
          requiredVariables: z.array(EnvironmentVariableName).max(64).default([]),
          /**
           * Values the person enters on the card before connecting (see
           * `@opengeni/contracts/capability-connect-inputs`). `value` is what
           * the agent filled in; the person can change it.
           */
          inputs: z
            .array(
              z
                .object({
                  id: z.string().min(1).max(64),
                  label: z.string().min(1).max(128),
                  placeholder: z.string().min(1).max(256).optional(),
                  value: z.string().max(2048).optional(),
                })
                .strict(),
            )
            .max(8)
            .optional(),
        })
        .optional(),
      /** An agent suggestion, not a catalog entry or authority to contact this URL. */
      setupRequest: CustomMcpSetupRequest.optional(),
      /**
       * The Connected Machine the agent asked for, when a Connected Machine card
       * answers a refused switch or one-off command. Names the request; it grants
       * nothing.
       */
      requestedSandboxId: primitives.optionalUuid,
      /**
       * Why a Connected Machine card was posted, when it is for something
       * narrower than running this chat on a machine. `chrome`: the agent needs
       * the person's own Chrome, so the card leads with connecting a computer
       * and adding the Opengeni Browser extension. Grants nothing.
       */
      purpose: z.literal("chrome").optional(),
    })
    .superRefine((payload, context) => {
      if (payload.setupRequest && (payload.capability || payload.authoritySource === "host")) {
        context.addIssue({
          code: "custom",
          message: "A setup proposal cannot carry connection authority",
          path: ["setupRequest"],
        });
      }
      if (payload.authoritySource === "host") {
        if (payload.reason !== "unsupported_auth") {
          context.addIssue({
            code: "custom",
            message: "host auth-needed events require the legacy-safe unsupported_auth reason",
            path: ["reason"],
          });
        }
        if (!payload.hostReason) {
          context.addIssue({
            code: "custom",
            message: "host auth-needed events require hostReason",
            path: ["hostReason"],
          });
        }
      } else if (payload.hostReason) {
        context.addIssue({
          code: "custom",
          message: "hostReason is reserved for host-owned auth-needed events",
          path: ["hostReason"],
        });
      }
      if (payload.accountReason && payload.reason !== "unsupported_auth") {
        context.addIssue({
          code: "custom",
          message: "accountReason requires the legacy-safe unsupported_auth reason",
          path: ["reason"],
        });
      }
    }),
);

export type ToolAuthNeededPayload = z.infer<typeof ToolAuthNeededPayload>;

/** A host-owned non-tool credential needed by the active run. */
export const CredentialAuthNeededPayload = /* @__PURE__ */ defineSchema(() =>
  z.object({
    credentialClass: z.literal("run"),
    providerDomain: z.string().min(1).optional(),
    connectionId: z.string().min(1).optional(),
    reason: z.enum(["missing_connection", "expired", "insufficient_scope", "refresh_failed"]),
    scopes: z.array(primitives.nonEmptyString).optional(),
    resource: z.string().min(1).optional(),
    authorizationUrl: z.string().url().optional(),
    message: z.string().min(1).optional(),
  }),
);

export type CredentialAuthNeededPayload = z.infer<typeof CredentialAuthNeededPayload>;

// Channel-B stream-event payloads (07-channel-b §1.2). SessionEvent.payload is
// z.unknown() (NOT a discriminated union) — these are standalone schemas parsed
// explicitly at the producer (the API-direct handshake/rotation) and the SDK/
// React consumer. The rotation payload carries the freshly-minted data-plane URL
// + the scoped stream token so a connected client hot-swaps its noVNC socket.
export const StreamUrlRotatedPayload = /* @__PURE__ */ defineSchema(() =>
  z.object({
    url: z.string().url(),
    token: primitives.nullableString,
    expiresAt: z.string().datetime().nullable(),
    // The epoch the new URL was minted under (the box-rollover fence the client
    // reconciles against). A client must drop a rotation event whose epoch it has
    // already advanced past.
    leaseEpoch: primitives.nonnegativeInteger,
    transport: z.literal("vnc-ws"),
    // The viewer holder this URL is for (so a client filters out other viewers').
    viewerId: primitives.nullableUuid.default(null),
  }),
);

export type StreamUrlRotatedPayload = z.infer<typeof StreamUrlRotatedPayload>;

export const StreamOpenedPayload = /* @__PURE__ */ defineSchema(() =>
  z.object({
    viewerId: primitives.uuid,
    shared: primitives.boolean.default(false),
    viewerCount: primitives.nonnegativeInteger,
  }),
);

export type StreamOpenedPayload = z.infer<typeof StreamOpenedPayload>;

export const StreamClosedPayload = /* @__PURE__ */ defineSchema(() =>
  z.object({
    viewerId: primitives.uuid,
    reason: z.enum(["client-disconnect", "reaped", "revoked", "box-rollover"]),
    viewerCount: primitives.nonnegativeInteger,
  }),
);

export type StreamClosedPayload = z.infer<typeof StreamClosedPayload>;

export const StreamRevokedPayload = /* @__PURE__ */ defineSchema(() =>
  z.object({
    viewerId: primitives.nullableUuid.default(null),
    reason: z.enum(["grant-revoked", "session-failed", "admin"]),
  }),
);

export type StreamRevokedPayload = z.infer<typeof StreamRevokedPayload>;

// ── Recording payloads (P4.3 / module 05 §3.4) ──────────────────────────────
// SessionEvent.payload is z.unknown() (NOT a discriminated union) — these are
// standalone schemas parsed explicitly at the producer (the recording activity)
// and the SDK/React consumer. The codec/contentType pair stays consistent
// (h264-mp4↔video/mp4, vp9-webm↔video/webm).
export const RecordingMode = /* @__PURE__ */ defineSchema(() =>
  z.enum(["manual", "on-turn", "on-verify"]),
);

export type RecordingMode = z.infer<typeof RecordingMode>;

export const RecordingCodec = /* @__PURE__ */ defineSchema(() => z.enum(["h264-mp4", "vp9-webm"]));

export type RecordingCodec = z.infer<typeof RecordingCodec>;

export const RecordingContentType = /* @__PURE__ */ defineSchema(() =>
  z.enum(["video/mp4", "video/webm"]),
);

export type RecordingContentType = z.infer<typeof RecordingContentType>;

export const RecordingStartedPayload = /* @__PURE__ */ defineSchema(() =>
  z.object({
    recordingId: primitives.uuid,
    turnId: primitives.nullableUuid,
    mode: RecordingMode,
    codec: RecordingCodec,
    dimensions: z.tuple([primitives.positiveInteger, primitives.positiveInteger]),
    framerate: primitives.positiveInteger,
    startedAt: primitives.string, // ISO
    // The verification rationale ("agent-verification: tf apply succeeded"). Agent-
    // authored free text — the producer caps + scrubs it before emit.
    reason: z.string().nullable().optional(),
  }),
);

export type RecordingStartedPayload = z.infer<typeof RecordingStartedPayload>;

export const RecordingAvailablePayload = /* @__PURE__ */ defineSchema(() =>
  z.object({
    recordingId: primitives.uuid,
    turnId: primitives.nullableUuid,
    codec: RecordingCodec,
    contentType: RecordingContentType,
    // The @opengeni/storage object key. NO long-lived URL in the event — clients
    // mint a short-TTL signed GET via GET …/recordings/:id/url.
    storageKey: primitives.string,
    durationSeconds: z.number().nonnegative().nullable(),
    sizeBytes: primitives.nonnegativeInteger,
    dimensions: z.tuple([primitives.positiveInteger, primitives.positiveInteger]),
  }),
);

export type RecordingAvailablePayload = z.infer<typeof RecordingAvailablePayload>;

// `max-bytes-exceeded` is distinct from `timeout` (the -t ceiling hitting is a
// SUCCESSFUL finalize, never a failure) — the adversarial-review F7 fix.
export const RecordingFailedReason = /* @__PURE__ */ defineSchema(() =>
  z.enum([
    "ffmpeg-error",
    "box-death",
    "box-rollover",
    "upload-failed",
    "max-bytes-exceeded",
    "display-unavailable",
  ]),
);

export type RecordingFailedReason = z.infer<typeof RecordingFailedReason>;

export const RecordingFailedPayload = /* @__PURE__ */ defineSchema(() =>
  z.object({
    recordingId: primitives.uuid,
    turnId: primitives.nullableUuid,
    reason: RecordingFailedReason,
    // Exact ffmpeg stderr/error detail. Event transport limits must reject or
    // paginate rather than rewriting this canonical diagnostic.
    detail: z.string().nullable().optional(),
  }),
);

export type RecordingFailedPayload = z.infer<typeof RecordingFailedPayload>;

// ── Structured sandbox services ─────────────────────────────────────────────
// Two transports on one spine: the A2 request/response shapes (FsNode tree,
// GitDiff hunks, terminal exec) are returned INLINE on synchronous API-direct
// routes (never the bus); the A1 notification payloads below ride the durable
// SSE event log so every viewer's Pierre tree / diff / terminal stays live.

// --- A1 event payloads -------------------------------------------------------

// The agent's command-output firehose, enriched. Backward-compatible widening
// of the existing sandbox.command.output.delta (consumers read `chunk`); the
// producer may now also stamp stream/commandId/seq for finer terminal rendering.
export const SandboxCommandOutputDeltaPayload = /* @__PURE__ */ defineSchema(() =>
  z.object({
    stream: z.enum(["stdout", "stderr"]).default("stdout"),
    chunk: primitives.string, // raw bytes, utf-8 (lossy) — terminal is opaque-ish
    commandId: z.string().optional(), // groups deltas to one agent command
    seq: z.number().int().nonnegative().optional(), // intra-command ordering hint
  }),
);

export type SandboxCommandOutputDeltaPayload = z.infer<typeof SandboxCommandOutputDeltaPayload>;

export const FsChangeKind = /* @__PURE__ */ defineSchema(() =>
  z.enum(["created", "modified", "deleted", "renamed"]),
);

export type FsChangeKind = z.infer<typeof FsChangeKind>;

export const FsChangedPayload = /* @__PURE__ */ defineSchema(() =>
  z.object({
    changes: z
      .array(
        z.object({
          path: primitives.string, // workspace-relative POSIX path
          kind: FsChangeKind,
          isDir: primitives.boolean.default(false),
          sizeBytes: z.number().int().nonnegative().nullable().default(null),
          oldPath: z.string().optional(), // for "renamed"
        }),
      )
      .min(1),
    source: z.enum(["write", "watch", "agent"]).default("write"),
    // Monotonic FS revision (per-lease, paired with leaseEpoch for staleness).
    revision: primitives.nonnegativeInteger,
    // The lease epoch the revision was minted under: a client invalidates on a
    // (leaseEpoch, revision) tuple change, never a bare revision compare (H3 —
    // revision resets to 0 on box re-key, so a bare monotonic compare goes stale).
    leaseEpoch: primitives.nonnegativeInteger.default(0),
  }),
);

export type FsChangedPayload = z.infer<typeof FsChangedPayload>;

export const GitChangedPayload = /* @__PURE__ */ defineSchema(() =>
  z.object({
    head: primitives.nullableString, // current branch or detached SHA
    dirty: primitives.boolean, // working tree has uncommitted changes
    ahead: primitives.nonnegativeInteger.default(0),
    behind: primitives.nonnegativeInteger.default(0),
    changedFileCount: primitives.nonnegativeInteger,
    reason: z
      .enum(["commit", "checkout", "stage", "worktree", "fetch", "unknown"])
      .default("unknown"),
    revision: primitives.nonnegativeInteger.default(0),
    leaseEpoch: primitives.nonnegativeInteger.default(0),
  }),
);

export type GitChangedPayload = z.infer<typeof GitChangedPayload>;

export const TerminalPtyStartedPayload = /* @__PURE__ */ defineSchema(() =>
  z.object({
    ptyId: primitives.uuid,
    cols: primitives.positiveInteger,
    rows: primitives.positiveInteger,
    shell: primitives.string, // resolved shell, e.g. "/bin/bash"
    cwd: primitives.string,
  }),
);

export type TerminalPtyStartedPayload = z.infer<typeof TerminalPtyStartedPayload>;

export const TerminalPtyOutputDeltaPayload = /* @__PURE__ */ defineSchema(() =>
  z.object({
    ptyId: primitives.uuid,
    stream: z.enum(["stdout", "stderr"]).default("stdout"),
    chunk: primitives.string, // raw terminal bytes (incl. ANSI), utf-8 lossy
    seq: primitives.nonnegativeInteger, // strict per-pty ordering (owner-assigned)
  }),
);

export type TerminalPtyOutputDeltaPayload = z.infer<typeof TerminalPtyOutputDeltaPayload>;

export const TerminalPtyExitedPayload = /* @__PURE__ */ defineSchema(() =>
  z.object({
    ptyId: primitives.uuid,
    exitCode: z.number().int().nullable(),
    reason: z.enum(["exit", "killed", "owner_gone", "timeout", "lost"]),
  }),
);

export type TerminalPtyExitedPayload = z.infer<typeof TerminalPtyExitedPayload>;
