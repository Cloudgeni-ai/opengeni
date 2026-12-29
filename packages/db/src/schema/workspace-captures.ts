import { sql } from "drizzle-orm";
import {
  bigint,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { losslessCodecVersion, losslessText } from "../lossless-columns";
import { managedAccounts } from "./accounts";
import { sandboxRetainedProcesses } from "./sandbox-leases";
import { sessionTurns } from "./session-turns";
import { sessions } from "./sessions";
import { workspaces } from "./workspaces";

// The recording lifecycle states (P4.3). Exported so the activity + the query
// layer share one source of truth for the §3.1 state machine.
export const sessionRecordingStateValues = [
  "recording",
  "finalizing",
  "available",
  "failed",
] as const;

export const sessionRecordingModeValues = ["manual", "on-turn", "on-verify"] as const;

export const sessionRecordingCodecValues = ["h264-mp4", "vp9-webm"] as const;

// One row per recording — the durable index for the "agent films itself proving
// the fix" loop. ffmpeg x11grab of the SAME :0 humans watch, finalized by
// reading the bytes off the box and PUTting them to @opengeni/storage in the
// process that holds the resumed-by-id handle (never a Temporal payload, F10).
// Mirrors the account/workspace/session FK chain of sandboxSessionEnvelopes;
// turnId is ON DELETE SET NULL (a deleted turn must not kill the artifact row).
export const sessionRecordings = pgTable(
  "session_recordings",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => managedAccounts.id, { onDelete: "cascade" }),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    sessionId: uuid("session_id")
      .notNull()
      .references(() => sessions.id, { onDelete: "cascade" }),
    turnId: uuid("turn_id").references(() => sessionTurns.id, {
      onDelete: "set null",
    }),

    state: text("state", { enum: sessionRecordingStateValues }).notNull(),
    mode: text("mode", { enum: sessionRecordingModeValues }).notNull(),
    codec: text("codec", { enum: sessionRecordingCodecValues }).notNull(),

    storageKey: text("storage_key"),
    sizeBytes: bigint("size_bytes", { mode: "number" }),
    durationSeconds: numeric("duration_seconds").$type<number>(),

    width: integer("width").notNull(),
    height: integer("height").notNull(),

    reason: losslessText("reason"),
    reasonCodecVersion: losslessCodecVersion("reason_codec_version"),

    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    finalizedAt: timestamp("finalized_at", { withTimezone: true }),
  },
  (table) => ({
    sessionIdx: index("session_recordings_session_idx").on(
      table.workspaceId,
      table.sessionId,
      table.createdAt,
    ),
  }),
);

// Workbench v2 turn-end workspace capture (model: sessionRecordings).
// One row per capture revision — a point-in-time snapshot of a session's changed
// files, probed off the live box at turn end. The manifest (tree index + per-repo
// status/diff + file index) and each after-image blob live in @opengeni/storage;
// this row is the durable index the read routes serve from. `revision` is
// monotonic per session (unique (session_id, revision)); `blob_keys` records the
// content-addressed after-image keys this revision references so the keep-latest-10
// GC can delete only blobs no surviving revision shares (set-difference GC without
// a storage read). `lease_epoch` fences a write: an insert whose lease was
// superseded writes zero rows (see insertWorkspaceCapture).
export const workspaceCaptures = pgTable(
  "workspace_captures",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => managedAccounts.id, { onDelete: "cascade" }),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    sessionId: uuid("session_id")
      .notNull()
      .references(() => sessions.id, { onDelete: "cascade" }),
    turnId: uuid("turn_id").references(() => sessionTurns.id, {
      onDelete: "set null",
    }),

    revision: bigint("revision", { mode: "number" }).notNull(),
    leaseEpoch: integer("lease_epoch").notNull(),
    // 'available' on a committed capture. 'failed' reserved for a future two-phase
    // write; the current synchronous capture only ever inserts 'available'.
    state: text("state", { enum: ["available", "failed"] })
      .notNull()
      .default("available"),

    // Single JSON manifest blob (tree index + repos + file refs) — the cold-paint payload.
    manifestKey: text("manifest_key"),
    // Legacy: older releases also wrote the fs tree index as its own object. The
    // manifest embeds the same tree; current releases leave this null.
    treeIndexKey: text("tree_index_key"),
    // Content-addressed after-image blob keys this revision references (GC input).
    blobKeys: jsonb("blob_keys").$type<string[]>().notNull().default([]),

    sizeBytes: bigint("size_bytes", { mode: "number" }),
    stats: jsonb("stats").$type<Record<string, unknown>>().notNull().default({}),

    capturedAt: timestamp("captured_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    sessionRevision: uniqueIndex("workspace_captures_session_revision_idx").on(
      table.sessionId,
      table.revision,
    ),
    latest: index("workspace_captures_latest_idx").on(
      table.workspaceId,
      table.sessionId,
      table.revision,
    ),
  }),
);

// Interactive PTY sessions. An OPEN PTY adopts one exact retained process; the
// provider's numeric exec-session id is only a copied locator and never authority
// on its own. Provider/lease/route/admission identity is copied onto the row so a
// stale pointer or box epoch cannot redirect control to a rival process. Legacy
// numeric-only rows are closed by the maintenance cutover and may retain null
// identity columns only in that terminal state.
export const sandboxPtySessions = pgTable(
  "sandbox_pty_sessions",
  {
    id: uuid("id").primaryKey().defaultRandom(), // == ptyId on the wire
    accountId: uuid("account_id")
      .notNull()
      .references(() => managedAccounts.id, { onDelete: "cascade" }),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    sessionId: uuid("session_id")
      .notNull()
      .references(() => sessions.id, { onDelete: "cascade" }),
    leaseId: uuid("lease_id"),
    sandboxGroupId: uuid("sandbox_group_id"),
    retainedProcessId: uuid("retained_process_id"),
    openAdmissionId: uuid("open_admission_id"),
    // Copied provider locator for the adopted retained process.
    execSessionId: integer("exec_session_id"),
    leaseEpoch: integer("lease_epoch").notNull(),
    providerBackend: text("provider_backend"),
    providerInstanceId: text("provider_instance_id"),
    routeKind: text("route_kind", { enum: ["home", "active"] }),
    routeTargetId: uuid("route_target_id"),
    routeEpoch: integer("route_epoch"),
    cols: integer("cols").notNull(),
    rows: integer("rows").notNull(),
    shell: text("shell").notNull(),
    cwd: text("cwd").notNull(),
    status: text("status").notNull().default("open"), // 'open' | 'closed'
    // The viewer grant/subject that opened it (free-text — access subjects are not
    // always UUIDs, M5; so a text column, never a uuid NOT NULL).
    openedBy: text("opened_by").notNull(),
    lastInputAt: timestamp("last_input_at", { withTimezone: true }).notNull().defaultNow(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    closedAt: timestamp("closed_at", { withTimezone: true }),
  },
  (table) => ({
    retainedProcessScope: foreignKey({
      name: "sandbox_pty_sessions_retained_process_scope_fk",
      columns: [
        table.accountId,
        table.workspaceId,
        table.sessionId,
        table.leaseId,
        table.retainedProcessId,
      ],
      foreignColumns: [
        sandboxRetainedProcesses.accountId,
        sandboxRetainedProcesses.workspaceId,
        sandboxRetainedProcesses.sessionId,
        sandboxRetainedProcesses.leaseId,
        sandboxRetainedProcesses.id,
      ],
    }).onDelete("restrict"),
    openIdx: index("sandbox_pty_sessions_session_idx")
      .on(table.workspaceId, table.sessionId)
      .where(sql`${table.status} = 'open'`),
    processIdx: uniqueIndex("sandbox_pty_sessions_open_process_uq")
      .on(table.retainedProcessId)
      .where(sql`${table.status} = 'open'`),
    openIdentityValid: check(
      "sandbox_pty_sessions_open_identity_check",
      sql`${table.status} <> 'open' or (
        ${table.leaseId} is not null
        and ${table.sandboxGroupId} is not null
        and ${table.retainedProcessId} is not null
        and ${table.openAdmissionId} is not null
        and ${table.execSessionId} > 0
        and octet_length(${table.providerBackend}) between 1 and 64
        and octet_length(${table.providerInstanceId}) between 1 and 512
        and ${table.routeKind} in ('home', 'active')
        and (${table.routeKind} = 'active' or ${table.routeTargetId} is null)
        and ${table.routeEpoch} is not null
        and ${table.leaseEpoch} >= 0
        and ${table.routeEpoch} >= 0
      )`,
    ),
  }),
);
