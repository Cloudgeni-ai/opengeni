import { and, eq, sql } from "drizzle-orm";
import * as schema from "../schema";
import {
  type Database,
  rawRows,
  setSubjectRlsContext,
  withRlsContext,
  withWorkspaceRls,
} from "../database";
import { finalizeEnrollmentInScope } from "./enrollment-finalization";
import {
  type EnrollmentExposure,
  type EnrollmentOs,
  type EnrollmentRecord,
  type SandboxRecord,
  mapEnrollment,
  mapSandbox,
} from "./enrollment-rows";

// ---- device-flow enrollment requests (M5, migration 0025) -----------------
//
// The OAuth 2.0 device-authorization (RFC 8628) PENDING request: one short-TTL,
// single-use row per in-flight enrollment. The agent starts a flow (gets a
// device_code + user_code), the user approves it (LOUD consent capture +
// createEnrollment + createSandbox), and the agent polls the device_code for the
// resulting EnrollmentCredentials.

export type DeviceEnrollmentStatus = (typeof schema.deviceEnrollmentStatusValues)[number];

export type DeviceEnrollmentRequestRecord = {
  id: string;
  deviceCode: string;
  userCode: string;
  accountId: string;
  workspaceId: string;
  pubkey: string;
  os: EnrollmentOs;
  arch: string;
  machineName: string | null;
  requestedExposure: EnrollmentExposure;
  canOfferDisplay: boolean;
  requestsScreenControl: boolean;
  status: DeviceEnrollmentStatus;
  approvedBySubjectId: string | null;
  approvedBySubjectLabel: string | null;
  allowScreenControl: boolean;
  approvedAt: string | null;
  enrollmentId: string | null;
  sandboxId: string | null;
  expiresAt: string;
  createdAt: string;
  updatedAt: string;
};

function mapDeviceEnrollmentRequest(
  row: typeof schema.deviceEnrollmentRequests.$inferSelect,
): DeviceEnrollmentRequestRecord {
  return {
    id: row.id,
    deviceCode: row.deviceCode,
    userCode: row.userCode,
    accountId: row.accountId,
    workspaceId: row.workspaceId,
    pubkey: row.pubkey,
    os: row.os as EnrollmentOs,
    arch: row.arch,
    machineName: row.machineName ?? null,
    requestedExposure: row.requestedExposure as EnrollmentExposure,
    canOfferDisplay: row.canOfferDisplay,
    requestsScreenControl: row.requestsScreenControl,
    status: row.status as DeviceEnrollmentStatus,
    approvedBySubjectId: row.approvedBySubjectId ?? null,
    approvedBySubjectLabel: row.approvedBySubjectLabel ?? null,
    allowScreenControl: row.allowScreenControl,
    approvedAt: row.approvedAt ? row.approvedAt.toISOString() : null,
    enrollmentId: row.enrollmentId ?? null,
    sandboxId: row.sandboxId ?? null,
    expiresAt: row.expiresAt.toISOString(),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

// Persist a fresh PENDING device-auth request (the agent's POST /start). The
// caller supplies the unguessable device_code + user_code (minted with a CSPRNG)
// and the short TTL. RLS-scoped to the workspace the flow binds to.
export async function createDeviceEnrollmentRequest(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    deviceCode: string;
    userCode: string;
    pubkey: string;
    os?: EnrollmentOs;
    arch?: string;
    machineName?: string | null;
    requestedExposure?: EnrollmentExposure;
    canOfferDisplay?: boolean;
    requestsScreenControl?: boolean;
    expiresAt: Date;
  },
): Promise<DeviceEnrollmentRequestRecord> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      const [row] = await scopedDb
        .insert(schema.deviceEnrollmentRequests)
        .values({
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          deviceCode: input.deviceCode,
          userCode: input.userCode,
          pubkey: input.pubkey,
          os: input.os ?? "linux",
          arch: input.arch ?? "x86_64",
          machineName: input.machineName ?? null,
          requestedExposure: input.requestedExposure ?? "whole-machine",
          canOfferDisplay: input.canOfferDisplay ?? false,
          requestsScreenControl: input.requestsScreenControl ?? false,
          status: "pending",
          expiresAt: input.expiresAt,
        })
        .returning();
      if (!row) {
        throw new Error("Failed to create device enrollment request");
      }
      return mapDeviceEnrollmentRequest(row);
    },
  );
}

// Look up a request by its opaque device_code (the agent's poll key). The
// device_code IS the capability (unguessable + unique) and the agent has NO
// workspace context yet, so resolve (account_id, workspace_id) via the SECURITY
// DEFINER resolver (mirrors the global reaper's cross-workspace read), then re-read
// the FULL row under that workspace's RLS scope. Returns null when unknown.
export async function getDeviceEnrollmentRequestByDeviceCode(
  db: Database,
  deviceCode: string,
): Promise<DeviceEnrollmentRequestRecord | null> {
  const resolved = await db.execute<{
    account_id: string;
    workspace_id: string;
  }>(sql`
    select account_id, workspace_id from opengeni_private.resolve_device_enrollment_request(${deviceCode})
  `);
  const ctx = resolved[0];
  if (!ctx) {
    return null;
  }
  return await withRlsContext(
    db,
    { accountId: ctx.account_id, workspaceId: ctx.workspace_id },
    async (scopedDb) => {
      const [row] = await scopedDb
        .select()
        .from(schema.deviceEnrollmentRequests)
        .where(eq(schema.deviceEnrollmentRequests.deviceCode, deviceCode))
        .limit(1);
      return row ? mapDeviceEnrollmentRequest(row) : null;
    },
  );
}

// Look up the PENDING request for a user_code within a workspace (the approve
// lookup). Workspace-scoped: a user can only approve a request bound to a
// workspace they hold a grant in. Returns null when no LIVE pending row matches.
export async function getPendingDeviceEnrollmentRequestByUserCode(
  db: Database,
  workspaceId: string,
  userCode: string,
): Promise<DeviceEnrollmentRequestRecord | null> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const [row] = await scopedDb
      .select()
      .from(schema.deviceEnrollmentRequests)
      .where(
        and(
          eq(schema.deviceEnrollmentRequests.workspaceId, workspaceId),
          eq(schema.deviceEnrollmentRequests.userCode, userCode),
          eq(schema.deviceEnrollmentRequests.status, "pending"),
        ),
      )
      .limit(1);
    return row ? mapDeviceEnrollmentRequest(row) : null;
  });
}

// Look up the PENDING request for a user_code GLOBALLY (no workspace context) —
// the click-Grant approve page lookup (design 11 §B.1). The user_code is globally
// unique among LIVE (pending) rows, so — exactly like getDeviceEnrollmentRequestByDeviceCode
// resolves a device_code — this resolves (account_id, workspace_id) via the 0026
// SECURITY DEFINER resolver, then re-reads the FULL pending row under that
// workspace's RLS scope. The ROUTE then re-checks the caller holds a grant in the
// resolved workspace before returning anything. Returns null when no live pending
// row matches (an unknown / terminal / expired code).
export async function getPendingDeviceEnrollmentRequestByUserCodeGlobal(
  db: Database,
  userCode: string,
): Promise<DeviceEnrollmentRequestRecord | null> {
  const resolved = await db.execute<{
    account_id: string;
    workspace_id: string;
  }>(sql`
    select account_id, workspace_id from opengeni_private.resolve_pending_device_enrollment_by_user_code(${userCode})
  `);
  const ctx = resolved[0];
  if (!ctx) {
    return null;
  }
  return await withRlsContext(
    db,
    { accountId: ctx.account_id, workspaceId: ctx.workspace_id },
    async (scopedDb) => {
      const [row] = await scopedDb
        .select()
        .from(schema.deviceEnrollmentRequests)
        .where(
          and(
            eq(schema.deviceEnrollmentRequests.userCode, userCode),
            eq(schema.deviceEnrollmentRequests.status, "pending"),
          ),
        )
        .limit(1);
      return row ? mapDeviceEnrollmentRequest(row) : null;
    },
  );
}

// THE LOUD-CONSENT APPROVE (the user's POST /approve). In ONE transaction:
//   1. re-read the pending row FOR UPDATE (fence against a double-approve / a
//      concurrent expiry),
//   2. createEnrollment (idempotent upsert: pubkey, whole-machine exposure,
//      has_display from can_offer_display, allow_screen_control per the user's
//      decision, os/arch) → an enrollments row,
//   3. createSandbox (kind selfhosted, enrollment_id, a generated name) → a
//      sandboxes row (acceptance #2),
//   4. stamp the request approved + the consent record (WHO approved WHEN to WHAT)
//      + the resulting enrollment_id / sandbox_id.
// IDEMPOTENT: a re-approve of an ALREADY-approved row (same user_code re-submitted)
// returns the existing enrollment/sandbox WITHOUT re-running the enrollment upsert,
// so a lost approval response cannot rotate the credential generation. A genuinely
// fresh request for the same pubkey does run the upsert and rotates. An expired /
// denied / consumed row is a no-op (approved:false).
export async function approveDeviceEnrollmentRequest(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    scope?: EnrollmentRecord["scope"];
    allowOrganization?: boolean;
    requestId: string;
    allowScreenControl: boolean;
    approvedBySubjectId: string;
    approvedBySubjectLabel?: string | null;
    // A name for the generated sandbox (machine name or a fallback).
    sandboxName: string;
    now?: Date;
  },
): Promise<{
  approved: boolean;
  enrollment: EnrollmentRecord | null;
  sandbox: SandboxRecord | null;
}> {
  const now = input.now ?? new Date();
  const approveInScope = (database: Database) =>
    withRlsContext(
      database,
      { accountId: input.accountId, workspaceId: input.workspaceId },
      async (scopedDb) => {
        await setSubjectRlsContext(scopedDb, input.approvedBySubjectId);
        // Re-read FOR UPDATE under the txn so a concurrent approve / expiry can't race.
        const [pending] = await scopedDb
          .select()
          .from(schema.deviceEnrollmentRequests)
          .where(
            and(
              eq(schema.deviceEnrollmentRequests.workspaceId, input.workspaceId),
              eq(schema.deviceEnrollmentRequests.id, input.requestId),
            ),
          )
          .for("update")
          .limit(1);
        if (!pending) {
          return { approved: false, enrollment: null, sandbox: null };
        }
        // Already approved → idempotent return of the exact existing rows. Do not run
        // the finalize upsert again: that operation is the credential-generation
        // rotation boundary for a genuinely new enrollment request.
        if (pending.status === "approved") {
          if (!pending.enrollmentId || !pending.sandboxId) {
            throw new Error("Approved enrollment request is missing its finalized row ids");
          }
          const [existingEnrollment] = await scopedDb
            .select()
            .from(schema.enrollments)
            .where(
              and(
                eq(schema.enrollments.workspaceId, input.workspaceId),
                eq(schema.enrollments.id, pending.enrollmentId),
              ),
            )
            .limit(1);
          const [existingSandbox] = await scopedDb
            .select()
            .from(schema.sandboxes)
            .where(
              and(
                eq(schema.sandboxes.workspaceId, input.workspaceId),
                eq(schema.sandboxes.id, pending.sandboxId),
                eq(schema.sandboxes.enrollmentId, pending.enrollmentId),
              ),
            )
            .limit(1);
          if (!existingEnrollment || !existingSandbox) {
            throw new Error("Approved enrollment request references missing finalized rows");
          }
          return {
            approved: true,
            enrollment: mapEnrollment(existingEnrollment),
            sandbox: mapSandbox(existingSandbox),
          };
        }
        const expired = pending.expiresAt.getTime() <= now.getTime();
        if (pending.status === "denied" || pending.status === "consumed") {
          return { approved: false, enrollment: null, sandbox: null };
        }
        if (pending.status === "pending" && expired) {
          return { approved: false, enrollment: null, sandbox: null };
        }

        // The SHARED finalize core: upsert the enrollment (idempotent) + ensure a
        // selfhosted sandbox. RLS is already set on scopedDb's session and this call
        // runs INSIDE this FOR-UPDATE txn, so the re-read fence + the stamp below + the
        // enrollment/sandbox writes all commit atomically (semantics unchanged from the
        // pre-refactor inline block — acceptance #2 stays one machine). The headless
        // token exchange (finalizeEnrollmentByToken) calls the SAME core.
        const { enrollment, sandbox } = await finalizeEnrollmentInScope(scopedDb, {
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          ...(input.scope ? { scope: input.scope } : {}),
          allowOrganization: input.allowOrganization === true,
          pubkey: pending.pubkey,
          hasDisplay: pending.canOfferDisplay,
          allowScreenControl: input.allowScreenControl,
          os: pending.os as EnrollmentOs,
          arch: pending.arch,
          sandboxName: input.sandboxName,
          now,
        });

        // Stamp the request approved + the LOUD CONSENT record (who/when/what).
        await scopedDb
          .update(schema.deviceEnrollmentRequests)
          .set({
            status: "approved",
            allowScreenControl: input.allowScreenControl,
            approvedBySubjectId: input.approvedBySubjectId,
            approvedBySubjectLabel: input.approvedBySubjectLabel ?? null,
            approvedAt: now,
            enrollmentId: enrollment.id,
            sandboxId: sandbox.id,
            updatedAt: now,
          })
          .where(eq(schema.deviceEnrollmentRequests.id, pending.id));

        return { approved: true, enrollment, sandbox };
      },
    );
  if (input.scope !== "user") return await approveInScope(db);
  // Organization membership precedes the tenancy fence acquired by
  // withRlsContext, then the pending request and enrollment rows. A Database
  // can itself be a transaction holding locks: fail closed rather than wait
  // on an unknown caller's reverse-order prefix. The SQL finalizer repeats
  // this nonblocking check for direct callers and old binaries.
  return await db.transaction(async (tx) => {
    const database = tx as unknown as Database;
    const [fence] = await rawRows<{ acquired: boolean }>(
      database,
      sql`
      select pg_try_advisory_xact_lock(hashtextextended(
        ${`organization-membership:${input.accountId}`}, 0
      )) as acquired
    `,
    );
    if (!fence?.acquired) {
      throw Object.assign(new Error("Enrollment membership is changing; retry the transaction"), {
        code: "55P03",
      });
    }
    return await approveInScope(database);
  });
}

// Mark a pending request DENIED (an explicit user "no" at the approve page).
// Idempotent: a non-pending row is a no-op (denied:false).
export async function denyDeviceEnrollmentRequest(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    requestId: string;
  },
): Promise<{ denied: boolean }> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      const rows = await scopedDb
        .update(schema.deviceEnrollmentRequests)
        .set({ status: "denied", updatedAt: new Date() })
        .where(
          and(
            eq(schema.deviceEnrollmentRequests.workspaceId, input.workspaceId),
            eq(schema.deviceEnrollmentRequests.id, input.requestId),
            eq(schema.deviceEnrollmentRequests.status, "pending"),
          ),
        )
        .returning({ id: schema.deviceEnrollmentRequests.id });
      return { denied: rows.length > 0 };
    },
  );
}

// Flip an APPROVED request to CONSUMED once the agent has polled its credentials
// (single-use). Fenced on status='approved' so a double-poll consumes exactly once;
// a second poll then re-reads the consumed row and still returns credentials (the
// agent may legitimately retry the same poll) — the route decides. Returns whether
// THIS call performed the consume transition.
export async function consumeDeviceEnrollmentRequest(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    requestId: string;
  },
): Promise<{ consumed: boolean }> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      const rows = await scopedDb
        .update(schema.deviceEnrollmentRequests)
        .set({ status: "consumed", updatedAt: new Date() })
        .where(
          and(
            eq(schema.deviceEnrollmentRequests.workspaceId, input.workspaceId),
            eq(schema.deviceEnrollmentRequests.id, input.requestId),
            eq(schema.deviceEnrollmentRequests.status, "approved"),
          ),
        )
        .returning({ id: schema.deviceEnrollmentRequests.id });
      return { consumed: rows.length > 0 };
    },
  );
}
