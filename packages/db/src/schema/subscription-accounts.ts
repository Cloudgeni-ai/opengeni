import { sql } from "drizzle-orm";
import {
  check,
  foreignKey,
  index,
  integer,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { managedAccounts } from "./accounts";
import { workspaces } from "./workspaces";

// One durable logical human redemption. `processing` means the fresh provider
// detail preflight is still owed; `provider_started` means the POST may have
// reached upstream and every retry must reuse upstreamIdempotencyKey without
// requiring the credit to remain visible as available.
export const codexResetRedemptionAttempts = pgTable(
  "codex_reset_redemption_attempts",
  {
    id: uuid("id").primaryKey(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => managedAccounts.id, { onDelete: "cascade" }),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    credentialId: uuid("credential_id").notNull(),
    subjectId: text("subject_id").notNull(),
    browserSessionHash: text("browser_session_hash").notNull(),
    creditId: text("credit_id").notNull(),
    upstreamIdempotencyKey: uuid("upstream_idempotency_key").notNull().defaultRandom(),
    status: text("status").notNull().default("processing"),
    outcome: text("outcome"),
    claimHolderId: uuid("claim_holder_id"),
    claimExpiresAt: timestamp("claim_expires_at", { withTimezone: true }),
    confirmationExpiresAt: timestamp("confirmation_expires_at", {
      withTimezone: true,
    }).notNull(),
    providerStartedAt: timestamp("provider_started_at", { withTimezone: true }),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    lastFailureKind: text("last_failure_kind"),
    retryCount: integer("retry_count").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    workspaceAccount: foreignKey({
      name: "codex_reset_redemption_workspace_account_fk",
      columns: [table.workspaceId, table.accountId],
      foreignColumns: [workspaces.id, workspaces.accountId],
    }).onDelete("cascade"),
    upstreamKey: uniqueIndex("codex_reset_redemption_upstream_key_idx").on(
      table.upstreamIdempotencyKey,
    ),
    credentialCredit: uniqueIndex("codex_reset_redemption_credential_credit_idx")
      .on(table.workspaceId, table.credentialId, table.creditId)
      .where(
        sql`${table.status} <> 'completed' or ${table.outcome} in ('reset', 'alreadyRedeemed')`,
      ),
    workspaceCredential: index("codex_reset_redemption_workspace_credential_idx").on(
      table.workspaceId,
      table.credentialId,
      table.createdAt,
    ),
    claimExpiry: index("codex_reset_redemption_claim_expiry_idx")
      .on(table.claimExpiresAt)
      .where(sql`${table.status} <> 'completed'`),
    statusValid: check(
      "codex_reset_redemption_status_check",
      sql`${table.status} in ('processing', 'provider_started', 'completed')`,
    ),
    outcomeValid: check(
      "codex_reset_redemption_outcome_check",
      sql`${table.outcome} is null or ${table.outcome} in ('reset', 'nothingToReset', 'noCredit', 'alreadyRedeemed')`,
    ),
    completionConsistent: check(
      "codex_reset_redemption_completed_check",
      sql`(${table.status} = 'completed') = (${table.outcome} is not null and ${table.completedAt} is not null)`,
    ),
    retryCountValid: check(
      "codex_reset_redemption_retry_count_check",
      sql`${table.retryCount} >= 0`,
    ),
    humanSubjectValid: check(
      "codex_reset_redemption_human_subject_check",
      sql`${table.subjectId} like 'user:_%'`,
    ),
  }),
);
