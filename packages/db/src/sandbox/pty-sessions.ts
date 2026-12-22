import { type SQL, and, desc, eq, isNull } from "drizzle-orm";
import * as schema from "../schema";
import { type Database, withRlsContext, withWorkspaceRls } from "../database";

// ============================================================================
// Channel-A interactive PTY sessions (P4.4) — the ptyId <-> exec-session-id map.
// The ONLY new persistent state Channel A needs; FS/Git reads persist nothing.
// ============================================================================

export type SandboxPtySessionRow = {
  id: string;
  accountId: string;
  workspaceId: string;
  sessionId: string;
  leaseId: string | null;
  sandboxGroupId: string | null;
  retainedProcessId: string | null;
  openAdmissionId: string | null;
  execSessionId: number | null;
  leaseEpoch: number;
  providerBackend: string | null;
  providerInstanceId: string | null;
  routeKind: "home" | "active" | null;
  routeTargetId: string | null;
  routeEpoch: number | null;
  cols: number;
  rows: number;
  shell: string;
  cwd: string;
  status: "open" | "closed";
  openedBy: string;
  lastInputAt: string;
  createdAt: string;
  closedAt: string | null;
};

export type SandboxPtyProcessIdentity = {
  leaseId: string;
  sandboxGroupId: string;
  retainedProcessId: string;
  openAdmissionId: string;
  execSessionId: number;
  leaseEpoch: number;
  providerBackend: string;
  providerInstanceId: string;
  routeKind: "home" | "active";
  routeTargetId: string | null;
  routeEpoch: number;
};

export type SandboxOpenPtySessionRow = Omit<
  SandboxPtySessionRow,
  keyof SandboxPtyProcessIdentity | "status"
> &
  SandboxPtyProcessIdentity & { status: "open" };

function mapPtySession(row: typeof schema.sandboxPtySessions.$inferSelect): SandboxPtySessionRow {
  return {
    id: row.id,
    accountId: row.accountId,
    workspaceId: row.workspaceId,
    sessionId: row.sessionId,
    leaseId: row.leaseId ?? null,
    sandboxGroupId: row.sandboxGroupId ?? null,
    retainedProcessId: row.retainedProcessId ?? null,
    openAdmissionId: row.openAdmissionId ?? null,
    execSessionId: row.execSessionId ?? null,
    leaseEpoch: row.leaseEpoch,
    providerBackend: row.providerBackend ?? null,
    providerInstanceId: row.providerInstanceId ?? null,
    routeKind: (row.routeKind as "home" | "active" | null) ?? null,
    routeTargetId: row.routeTargetId ?? null,
    routeEpoch: row.routeEpoch ?? null,
    cols: row.cols,
    rows: row.rows,
    shell: row.shell,
    cwd: row.cwd,
    status: row.status as "open" | "closed",
    openedBy: row.openedBy,
    lastInputAt: row.lastInputAt.toISOString(),
    createdAt: row.createdAt.toISOString(),
    closedAt: row.closedAt ? row.closedAt.toISOString() : null,
  };
}

function mapOpenPtySession(
  row: typeof schema.sandboxPtySessions.$inferSelect,
): SandboxOpenPtySessionRow {
  const mapped = mapPtySession(row);
  if (
    mapped.status !== "open" ||
    mapped.leaseId === null ||
    mapped.sandboxGroupId === null ||
    mapped.retainedProcessId === null ||
    mapped.openAdmissionId === null ||
    mapped.execSessionId === null ||
    mapped.execSessionId <= 0 ||
    mapped.providerBackend === null ||
    mapped.providerInstanceId === null ||
    mapped.routeKind === null ||
    mapped.routeEpoch === null
  ) {
    throw new Error("Open PTY row lacks exact retained-process identity");
  }
  return mapped as SandboxOpenPtySessionRow;
}

function exactPtyIdentityPredicates(identity: SandboxPtyProcessIdentity): SQL[] {
  return [
    eq(schema.sandboxPtySessions.leaseId, identity.leaseId),
    eq(schema.sandboxPtySessions.sandboxGroupId, identity.sandboxGroupId),
    eq(schema.sandboxPtySessions.retainedProcessId, identity.retainedProcessId),
    eq(schema.sandboxPtySessions.openAdmissionId, identity.openAdmissionId),
    eq(schema.sandboxPtySessions.execSessionId, identity.execSessionId),
    eq(schema.sandboxPtySessions.leaseEpoch, identity.leaseEpoch),
    eq(schema.sandboxPtySessions.providerBackend, identity.providerBackend),
    eq(schema.sandboxPtySessions.providerInstanceId, identity.providerInstanceId),
    eq(schema.sandboxPtySessions.routeKind, identity.routeKind),
    identity.routeTargetId === null
      ? isNull(schema.sandboxPtySessions.routeTargetId)
      : eq(schema.sandboxPtySessions.routeTargetId, identity.routeTargetId),
    eq(schema.sandboxPtySessions.routeEpoch, identity.routeEpoch),
  ];
}

export async function insertPtySession(
  db: Database,
  input: {
    id: string;
    accountId: string;
    workspaceId: string;
    sessionId: string;
    identity: SandboxPtyProcessIdentity;
    cols: number;
    rows: number;
    shell: string;
    cwd: string;
    openedBy: string;
  },
): Promise<SandboxOpenPtySessionRow> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      const [row] = await scopedDb
        .insert(schema.sandboxPtySessions)
        .values({
          id: input.id,
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          sessionId: input.sessionId,
          leaseId: input.identity.leaseId,
          sandboxGroupId: input.identity.sandboxGroupId,
          retainedProcessId: input.identity.retainedProcessId,
          openAdmissionId: input.identity.openAdmissionId,
          execSessionId: input.identity.execSessionId,
          leaseEpoch: input.identity.leaseEpoch,
          providerBackend: input.identity.providerBackend,
          providerInstanceId: input.identity.providerInstanceId,
          routeKind: input.identity.routeKind,
          routeTargetId: input.identity.routeTargetId,
          routeEpoch: input.identity.routeEpoch,
          cols: input.cols,
          rows: input.rows,
          shell: input.shell,
          cwd: input.cwd,
          status: "open",
          openedBy: input.openedBy,
        })
        .returning();
      return mapOpenPtySession(row!);
    },
  );
}

/** Read an OPEN PTY row by ptyId. Returns null when absent or already closed. */
export async function getOpenPtySession(
  db: Database,
  input: { workspaceId: string; sessionId: string; ptyId: string },
): Promise<SandboxOpenPtySessionRow | null> {
  return await withWorkspaceRls(db, input.workspaceId, async (scopedDb) => {
    const [row] = await scopedDb
      .select()
      .from(schema.sandboxPtySessions)
      .where(
        and(
          eq(schema.sandboxPtySessions.workspaceId, input.workspaceId),
          eq(schema.sandboxPtySessions.sessionId, input.sessionId),
          eq(schema.sandboxPtySessions.id, input.ptyId),
          eq(schema.sandboxPtySessions.status, "open"),
        ),
      )
      .limit(1);
    return row ? mapOpenPtySession(row) : null;
  });
}

/** Refresh activity/geometry only when the full retained-process identity still
 * matches. A numeric provider locator or PTY UUID alone is never authority. */
export async function updatePtySessionActivity(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    ptyId: string;
    identity: SandboxPtyProcessIdentity;
    cols?: number;
    rows?: number;
  },
): Promise<SandboxOpenPtySessionRow | null> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      const set: Partial<typeof schema.sandboxPtySessions.$inferInsert> = {
        lastInputAt: new Date(),
      };
      if (input.cols !== undefined) set.cols = input.cols;
      if (input.rows !== undefined) set.rows = input.rows;
      const [row] = await scopedDb
        .update(schema.sandboxPtySessions)
        .set(set)
        .where(
          and(
            eq(schema.sandboxPtySessions.workspaceId, input.workspaceId),
            eq(schema.sandboxPtySessions.sessionId, input.sessionId),
            eq(schema.sandboxPtySessions.id, input.ptyId),
            eq(schema.sandboxPtySessions.status, "open"),
            ...exactPtyIdentityPredicates(input.identity),
          ),
        )
        .returning();
      return row ? mapOpenPtySession(row) : null;
    },
  );
}

/** Mark a PTY closed (idempotent — a double close on a closed row is a no-op). */
export async function closePtySession(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    ptyId: string;
    identity: SandboxPtyProcessIdentity;
  },
): Promise<SandboxPtySessionRow | null> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      const [row] = await scopedDb
        .update(schema.sandboxPtySessions)
        .set({ status: "closed", closedAt: new Date() })
        .where(
          and(
            eq(schema.sandboxPtySessions.workspaceId, input.workspaceId),
            eq(schema.sandboxPtySessions.sessionId, input.sessionId),
            eq(schema.sandboxPtySessions.id, input.ptyId),
            eq(schema.sandboxPtySessions.status, "open"),
            ...exactPtyIdentityPredicates(input.identity),
          ),
        )
        .returning();
      return row ? mapPtySession(row) : null;
    },
  );
}

/** List a session's OPEN PTYs (reattach + reap). */
export async function listOpenPtySessions(
  db: Database,
  workspaceId: string,
  sessionId: string,
): Promise<SandboxOpenPtySessionRow[]> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const rows = await scopedDb
      .select()
      .from(schema.sandboxPtySessions)
      .where(
        and(
          eq(schema.sandboxPtySessions.workspaceId, workspaceId),
          eq(schema.sandboxPtySessions.sessionId, sessionId),
          eq(schema.sandboxPtySessions.status, "open"),
        ),
      )
      .orderBy(desc(schema.sandboxPtySessions.createdAt));
    return rows.map(mapOpenPtySession);
  });
}
