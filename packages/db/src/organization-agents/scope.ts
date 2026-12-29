import {
  type ConsoleAuditAction,
  type OrgAgentDefinitionInput,
  canonicalOrgAgentDefinitionJson,
} from "@opengeni/contracts";
import { sql } from "drizzle-orm";
import { createHash } from "node:crypto";
import { insertConsoleAuditEvent } from "../console";
import { type Database, rawRows, withRlsContext } from "../database";
import type { OrgAgentActor } from "./errors";

/**
 * Makes organization agent rows visible for the rest of the current
 * transaction (or savepoint) and returns the previous setting for
 * {@link restoreOrgAgentsVisibility}. For callers that already hold a scoped
 * transaction, such as the turn worker.
 */
export async function enableOrgAgentsVisibility(tx: Database): Promise<string> {
  const [row] = await rawRows<{ previous: string | null }>(
    tx,
    sql`with previous as materialized (
        select current_setting('opengeni.org_agents_v1', true) as value)
      select previous.value as previous, set_config('opengeni.org_agents_v1', '1', true) as applied
      from previous`,
  );
  return row?.previous ?? "";
}

export async function restoreOrgAgentsVisibility(tx: Database, previous: string): Promise<void> {
  if (previous === "1") return;
  await tx.execute(sql`select set_config('opengeni.org_agents_v1', ${previous}, true)`);
}

/**
 * Runs `fn` in the organization's RLS scope (or one of its workspaces) with
 * organization agent rows visible. Nested calls restore the previous setting
 * when they return, as the RLS scope itself does.
 */
export async function withOrgAgentsScope<T>(
  db: Database,
  scope: { accountId: string; workspaceId?: string | null },
  fn: (tx: Database) => Promise<T>,
): Promise<T> {
  return await withRlsContext(
    db,
    { accountId: scope.accountId, workspaceId: scope.workspaceId ?? null },
    async (tx) => {
      const previous = await enableOrgAgentsVisibility(tx);
      const value = await fn(tx);
      await restoreOrgAgentsVisibility(tx, previous);
      return value;
    },
  );
}

/** `sha256:` + hex sha256 of the canonical definition JSON. */
export function orgAgentConfigHash(definition: OrgAgentDefinitionInput): string {
  return `sha256:${createHash("sha256").update(canonicalOrgAgentDefinitionJson(definition)).digest("hex")}`;
}

export async function audit(
  tx: Database,
  input: {
    accountId: string;
    actor: OrgAgentActor;
    action: ConsoleAuditAction;
    workspaceId?: string | null;
    detail: Record<string, unknown>;
  },
): Promise<void> {
  await insertConsoleAuditEvent(tx, {
    accountId: input.accountId,
    actorSubjectId: input.actor.subjectId,
    actorLabel: input.actor.label,
    action: input.action,
    workspaceId: input.workspaceId ?? null,
    sessionId: null,
    detail: input.detail,
  });
}

export function iso(value: unknown): string {
  return (value instanceof Date ? value : new Date(String(value))).toISOString();
}

export function isoOrNull(value: unknown): string | null {
  return value === null || value === undefined ? null : iso(value);
}

export function num(value: unknown): number {
  if (value === null || value === undefined) return 0;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}
