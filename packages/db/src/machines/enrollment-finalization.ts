import { and, eq, sql } from "drizzle-orm";
import * as schema from "../schema";
import { type Database, rawRows, setSubjectRlsContext, withRlsContext } from "../database";
import {
  type EnrollmentOs,
  type EnrollmentRecord,
  type SandboxRecord,
  mapEnrollment,
  mapSandbox,
} from "./enrollment-rows";

// The SHARED finalize core (design 11 §A2.3 "reuse, don't fork"): "upsert the
// enrollment (idempotent on (workspace_id, pubkey)) + ensure a kind='selfhosted'
// sandbox row" — the exact end state BOTH the device approve and the headless
// token exchange must produce. Takes an ALREADY-RLS-SCOPED `scopedDb` so the
// caller controls the transaction boundary:
//   * approveDeviceEnrollmentRequest calls it INSIDE its FOR-UPDATE txn (so the
//     re-read fence + the request stamp stay in ONE txn — semantics unchanged), and
//   * finalizeEnrollmentByToken calls it inside its OWN txn (no pending row exists
//     for a stateless token).
// A fresh finalize for the same (workspace, pubkey) re-activates the existing
// enrollment, atomically increments its credential generation, and REUSES its
// selfhosted sandbox — never a duplicate. Device-approval retries are intercepted
// before this helper so replaying one already-approved request does not rotate.
//
// A live personal machine belongs to the workspace it was connected from, and
// finalize_scoped_enrollment reuses the owner's live enrollment for the same
// public key wherever that is. Credentials and connection lookups are per
// workspace, so a personal finalize from any other workspace while it is live
// is refused with PersonalMachineConnectedElsewhereError (the machine serves
// the owner's other workspaces through grants instead). The caller's
// transaction rolls back, so nothing is written and a single-use token is not
// claimed. Once removed, the machine can be connected again from any of the
// owner's workspaces: a new enrollment is made there (0996).
export class PersonalMachineConnectedElsewhereError extends Error {
  constructor() {
    super("this machine was first connected as a personal machine from another workspace");
    this.name = "PersonalMachineConnectedElsewhereError";
  }
}

export async function finalizeEnrollmentInScope(
  scopedDb: Database,
  input: {
    accountId: string;
    workspaceId: string;
    scope?: EnrollmentRecord["scope"];
    allowOrganization?: boolean;
    pubkey: string;
    hasDisplay: boolean;
    allowScreenControl: boolean;
    os: EnrollmentOs;
    arch: string;
    sandboxName: string;
    now: Date;
  },
): Promise<{ enrollment: EnrollmentRecord; sandbox: SandboxRecord }> {
  if (input.scope !== undefined) {
    const [created] = await rawRows<{
      enrollmentId: string;
      sandboxId: string;
    }>(
      scopedDb,
      sql`select enrollment_id as "enrollmentId", sandbox_id as "sandboxId"
        from finalize_scoped_enrollment(
          ${input.accountId}::uuid, ${input.workspaceId}::uuid, ${input.scope},
          ${input.pubkey}, ${input.hasDisplay}, ${input.allowScreenControl},
          ${input.os}, ${input.arch}, ${input.sandboxName},
          ${input.allowOrganization === true}
        )`,
    );
    if (!created) throw new Error("Failed to finalize scoped enrollment");
    const [enrollmentRow] = await scopedDb
      .select()
      .from(schema.enrollments)
      .where(eq(schema.enrollments.id, created.enrollmentId))
      .limit(1);
    const [sandboxRow] = await scopedDb
      .select()
      .from(schema.sandboxes)
      .where(eq(schema.sandboxes.id, created.sandboxId))
      .limit(1);
    if (
      input.scope === "user" &&
      (!enrollmentRow || enrollmentRow.workspaceId !== input.workspaceId)
    ) {
      // The owner's existing enrollment for this key lives in another workspace:
      // this workspace cannot read it, and its credentials would not match.
      throw new PersonalMachineConnectedElsewhereError();
    }
    if (!enrollmentRow || !sandboxRow) throw new Error("Scoped enrollment finalize lost rows");
    return {
      enrollment: mapEnrollment(enrollmentRow),
      sandbox: mapSandbox(sandboxRow),
    };
  }
  // createEnrollment (idempotent upsert) — whole-machine is mandatory; display +
  // screen-control come from the agent's offer + the consenting decision. We inline
  // the insert here (rather than calling createEnrollment, which opens its OWN
  // scope) so it shares the caller's transaction.
  const [enrollmentRow] = await scopedDb
    .insert(schema.enrollments)
    .values({
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      pubkey: input.pubkey,
      exposure: "whole-machine",
      hasDisplay: input.hasDisplay,
      allowScreenControl: input.allowScreenControl,
      os: input.os,
      arch: input.arch,
      status: "active",
    })
    .onConflictDoUpdate({
      target: [schema.enrollments.workspaceId, schema.enrollments.pubkey],
      targetWhere: sql`authority_scope = 'workspace'`,
      set: {
        exposure: "whole-machine",
        hasDisplay: input.hasDisplay,
        allowScreenControl: input.allowScreenControl,
        os: input.os,
        arch: input.arch,
        status: "active",
        revokedAt: null,
        credentialGeneration: sql`${schema.enrollments.credentialGeneration} + 1`,
        updatedAt: input.now,
      },
    })
    .returning();
  if (!enrollmentRow) {
    throw new Error("Failed to create enrollment during finalize");
  }
  const enrollment = mapEnrollment(enrollmentRow);

  // Ensure a selfhosted sandbox for this enrollment. A re-finalize of the SAME
  // machine reuses the existing sandbox rather than creating a duplicate.
  const [existingSandbox] = await scopedDb
    .select()
    .from(schema.sandboxes)
    .where(
      and(
        eq(schema.sandboxes.workspaceId, input.workspaceId),
        eq(schema.sandboxes.enrollmentId, enrollment.id),
      ),
    )
    .limit(1);
  let sandbox: SandboxRecord;
  if (existingSandbox) {
    sandbox = mapSandbox(existingSandbox);
  } else {
    const [sandboxRow] = await scopedDb
      .insert(schema.sandboxes)
      .values({
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        kind: "selfhosted",
        name: input.sandboxName,
        enrollmentId: enrollment.id,
      })
      .returning();
    if (!sandboxRow) {
      throw new Error("Failed to create sandbox during finalize");
    }
    sandbox = mapSandbox(sandboxRow);
  }
  return { enrollment, sandbox };
}

// FINALIZE a headless enroll-token exchange (design 11 §A2.3). Produces the SAME
// end state as approveDeviceEnrollmentRequest — an enrollments row + a selfhosted
// sandbox row — but WITHOUT a pending device-flow request (a stateless `oget_`
// token carries the grant). Idempotent via the shared finalize core's upsert.
//
// A token with an id (`jti`) is single-use: its redemption is recorded in the
// same transaction as the enrollment, so it connects exactly one machine. The
// same machine (same public key) may repeat the exchange while its enrollment is
// still active; any other machine, or a machine removed since, gets
// EnrollTokenAlreadyRedeemedError and nothing is written. Legacy tokens without
// an id keep their old multi-use behavior until they expire.
// A personal token for a machine that is already its owner's personal machine
// from another workspace gets PersonalMachineConnectedElsewhereError, also
// without writing anything or claiming the token.
export class EnrollTokenAlreadyRedeemedError extends Error {
  constructor() {
    super("enroll token was already used to connect another machine");
    this.name = "EnrollTokenAlreadyRedeemedError";
  }
}

// A personal token's owner can no longer own a machine here: they left the
// organization, lost access to the minting workspace, or were suspended after
// the command was created. Nothing is written.
export class EnrollTokenOwnerUnavailableError extends Error {
  constructor(options?: { cause?: unknown }) {
    super(
      "the person who created this connect command can no longer connect machines here",
      options,
    );
    this.name = "EnrollTokenOwnerUnavailableError";
  }
}

export function databaseErrorCode(error: unknown): string {
  let current: unknown = error;
  for (let depth = 0; depth < 8 && current && typeof current === "object"; depth += 1) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === "string" && /^[0-9A-Z]{5}$/.test(code)) return code;
    current = (current as { cause?: unknown }).cause;
  }
  return "";
}

export async function finalizeEnrollmentByToken(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    /**
     * The signed owner of a personal (`enroll_user`) token. When present the
     * machine is created user-owned through the same scoped finalizer and
     * organization-membership fence as a personal device-flow approval, which
     * rechecks the owner's live membership and workspace access now.
     */
    ownerSubjectId?: string | null;
    pubkey: string;
    hasDisplay: boolean;
    allowScreenControl: boolean;
    os: EnrollmentOs;
    arch: string;
    sandboxName: string;
    /** The token's `jti`; when present the token is single-use. */
    tokenId?: string | null;
    /** The token's expiry; required with tokenId (bounds redemption retention). */
    tokenExpiresAt?: Date | null;
    now?: Date;
  },
): Promise<{ enrollment: EnrollmentRecord; sandbox: SandboxRecord }> {
  const now = input.now ?? new Date();
  const tokenId = input.tokenId ?? null;
  if (tokenId !== null && !input.tokenExpiresAt) {
    throw new Error("a single-use enroll token requires its expiry");
  }
  const ownerSubjectId = input.ownerSubjectId ?? null;
  if (ownerSubjectId !== null && !ownerSubjectId.trim()) {
    throw new Error("a personal enroll token requires its owner");
  }
  const finalizeInScope = (database: Database) =>
    withRlsContext(
      database,
      { accountId: input.accountId, workspaceId: input.workspaceId },
      async (scopedDb) => {
        if (ownerSubjectId !== null) {
          // The scoped finalizer reads the owner from this transaction-local
          // subject, exactly as a personal device-flow approval does.
          await setSubjectRlsContext(scopedDb, ownerSubjectId);
        }
        if (tokenId !== null) {
          // Expired redemptions can never match a live token; drop them so the
          // ledger stays bounded per workspace.
          await scopedDb.execute(sql`
          delete from enrollment_token_redemptions
          where workspace_id = ${input.workspaceId}::uuid
            and expires_at < ${new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString()}::timestamptz`);
          // Claim the token first. A concurrent claim by another machine blocks on
          // the primary key, then sees this row and is refused.
          const claimed = await rawRows<{ tokenId: string }>(
            scopedDb,
            sql`insert into enrollment_token_redemptions
                (token_id, account_id, workspace_id, pubkey, expires_at, redeemed_at)
              values (${tokenId}, ${input.accountId}::uuid, ${input.workspaceId}::uuid,
                ${input.pubkey}, ${input.tokenExpiresAt!.toISOString()}::timestamptz,
                ${now.toISOString()}::timestamptz)
              on conflict (token_id) do nothing
              returning token_id as "tokenId"`,
          );
          if (claimed.length === 0) {
            // A repeat by the same machine is a retry only while the machine it
            // connected is still enrolled; a removed machine needs a new token.
            const [existing] = await rawRows<{ pubkey: string; enrollmentActive: boolean }>(
              scopedDb,
              sql`select r.pubkey,
                       coalesce(e.status = 'active', false) as "enrollmentActive"
                from enrollment_token_redemptions r
                left join enrollments e on e.id = r.enrollment_id
                where r.token_id = ${tokenId}
                  and r.workspace_id = ${input.workspaceId}::uuid`,
            );
            if (!existing || existing.pubkey !== input.pubkey || !existing.enrollmentActive) {
              throw new EnrollTokenAlreadyRedeemedError();
            }
          }
        }
        const finalized = await finalizeEnrollmentInScope(scopedDb, {
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          ...(ownerSubjectId !== null ? { scope: "user" as const } : {}),
          pubkey: input.pubkey,
          hasDisplay: input.hasDisplay,
          allowScreenControl: input.allowScreenControl,
          os: input.os,
          arch: input.arch,
          sandboxName: input.sandboxName,
          now,
        });
        if (tokenId !== null) {
          await scopedDb.execute(sql`
          update enrollment_token_redemptions
          set enrollment_id = ${finalized.enrollment.id}::uuid
          where token_id = ${tokenId}
            and workspace_id = ${input.workspaceId}::uuid`);
        }
        return finalized;
      },
    );
  if (ownerSubjectId === null) return await finalizeInScope(db);
  // Organization membership precedes the tenancy fence, then the redemption and
  // enrollment rows (the same order as approveDeviceEnrollmentRequest). Fail
  // closed on contention rather than wait on an unknown reverse-order holder.
  try {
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
      return await finalizeInScope(database);
    });
  } catch (error) {
    // P0002: no active organization membership for the owner (STRICT lookup);
    // 42501: the owner no longer has access to the minting workspace.
    const code = databaseErrorCode(error);
    if (code === "P0002" || code === "42501") {
      throw new EnrollTokenOwnerUnavailableError({ cause: error });
    }
    throw error;
  }
}
