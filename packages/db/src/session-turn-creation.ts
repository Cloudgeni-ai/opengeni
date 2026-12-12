import type {
  BillingOrigin,
  ClaudeProviderAccountAuthoritySnapshotV1,
  ConnectionAccountIntent,
  McpConnectionAccountBinding,
  McpPersonalConnectionDelegation,
  SessionTurnSource,
  SessionTurnSurface,
  SubscriptionPersonalAuthorityV2,
  XaiProviderAccountAuthoritySnapshotV1,
} from "@opengeni/contracts";
import { sql } from "drizzle-orm";
import type { Database } from "./database";
import { withLosslessContentWriteVersion } from "./lossless-json";
import * as schema from "./schema";
import { copySubscriptionAuthorityCompatInTransaction } from "./subscription-core-acceptance-authority";
import { initiatorColumns, type FrozenTurnInitiator } from "./turn-initiator";

/**
 * Where a turn came from. Every field is required so each creation path
 * decides it explicitly instead of inheriting a column default.
 */
export type SessionTurnOrigin = {
  source: SessionTurnSource;
  /** Content-free product surface the request entered through. */
  surface: SessionTurnSurface | null;
  /**
   * Funding origin frozen on the turn. Null lets the database inherit the
   * session's latest frozen origin (migration 1128's insert trigger).
   */
  billingOrigin: BillingOrigin | null;
};

/**
 * The authority a turn is accepted with. It is immutable once the row exists,
 * so every field is required: a creation path that forgets one fails to
 * compile instead of writing a column default that later decides what the
 * turn may do or who pays.
 */
export type SessionTurnAuthority = {
  initiator: Pick<FrozenTurnInitiator, "initiator" | "context">;
  /** Exact causal human; null means pure service work with no human-bound authority. */
  initiatingHumanSubjectId: string | null;
  personalConnectionDelegations: readonly McpPersonalConnectionDelegation[];
  mcpAccountBindings: McpConnectionAccountBinding[] | null;
  connectionAccountIntent: ConnectionAccountIntent | null;
  xaiProviderAccountAuthoritySnapshot: XaiProviderAccountAuthoritySnapshotV1;
  claudeProviderAccountAuthoritySnapshot: ClaudeProviderAccountAuthoritySnapshotV1;
  /**
   * Accepted v2 subscription authority. Never null: a turn that froze no
   * personal authority carries the empty value (`subscriptionAuthorityV2OrEmpty`).
   * The `session_turns_live_subscription_authority_check` constraint enforces it.
   */
  subscriptionAuthority: SubscriptionPersonalAuthorityV2;
  /** Receiving-session turn whose authority an informational inbox turn copies. */
  executionContextTurnId: string | null;
  /** Scheduled occurrence that accepted this turn. */
  scheduledTaskRunId: string | null;
};

type OriginColumn = keyof SessionTurnOrigin;
type AuthorityColumn =
  | "initiatorKind"
  | "initiatorSubjectId"
  | "initiatorContext"
  | Exclude<keyof SessionTurnAuthority, "initiator">;

/** Every other column of the new row: routing, content, execution policy and timing. */
export type SessionTurnRowValues = Omit<
  typeof schema.sessionTurns.$inferInsert,
  OriginColumn | AuthorityColumn | "promptCodecVersion" | "status"
> & {
  status: "queued" | "running";
  createdAt: Date;
  updatedAt: Date;
};

export type SessionTurnRow = typeof schema.sessionTurns.$inferSelect;

/**
 * The turn row was written but its compatibility copy of the accepted
 * authority failed: not an acceptance refusal. `cause` is the original error.
 */
export class SessionTurnAuthorityCopyError extends Error {
  constructor(cause: unknown) {
    super("Failed to record the turn's accepted subscription authority", { cause });
    this.name = "SessionTurnAuthorityCopyError";
  }
}

/**
 * The one way a session turn row is created. Production paths (a session's
 * first message, a human or agent prompt, internal updates and goal
 * continuations, context compaction) and test fixtures all call it.
 *
 * It writes the row with its origin and accepted authority, binds the causal
 * human for personal-connection acceptance triggers, and records the
 * subscription compatibility copy of the frozen authority. Run it inside the
 * caller's transaction, after the caller has locked the session.
 */
export async function insertSessionTurn(
  db: Database,
  input: {
    turn: SessionTurnRowValues;
    origin: SessionTurnOrigin;
    authority: SessionTurnAuthority;
    /**
     * Throw a failure to record the compatibility copy as
     * `SessionTurnAuthorityCopyError`, for a caller that treats a failed
     * insert as an acceptance refusal and must not treat this one as one.
     */
    distinguishAuthorityCopyFailure?: boolean;
  },
): Promise<SessionTurnRow> {
  const { turn, origin, authority } = input;
  if (authority.personalConnectionDelegations.length > 0) {
    if (!authority.initiatingHumanSubjectId) {
      throw new Error("Personal connection acceptance requires an initiating human");
    }
    // Transaction-local (or savepoint-local): the acceptance triggers compare
    // every delegation owner with this exact causal human.
    await db.execute(sql`
      SELECT set_config(
        'opengeni.initiating_human_subject_id',
        ${authority.initiatingHumanSubjectId},
        true
      )
    `);
  }
  const [row] = await db
    .insert(schema.sessionTurns)
    .values(
      withLosslessContentWriteVersion(
        {
          ...turn,
          source: origin.source,
          surface: origin.surface,
          billingOrigin: origin.billingOrigin,
          ...initiatorColumns(authority.initiator),
          initiatingHumanSubjectId: authority.initiatingHumanSubjectId,
          personalConnectionDelegations: [...authority.personalConnectionDelegations],
          mcpAccountBindings: authority.mcpAccountBindings,
          connectionAccountIntent: authority.connectionAccountIntent,
          xaiProviderAccountAuthoritySnapshot: authority.xaiProviderAccountAuthoritySnapshot,
          claudeProviderAccountAuthoritySnapshot: authority.claudeProviderAccountAuthoritySnapshot,
          subscriptionAuthority: authority.subscriptionAuthority,
          executionContextTurnId: authority.executionContextTurnId,
          scheduledTaskRunId: authority.scheduledTaskRunId,
        },
        "prompt",
        "promptCodecVersion",
      ),
    )
    .returning();
  if (!row) throw new Error("Failed to create session turn");
  try {
    await copySubscriptionAuthorityCompatInTransaction(db, [
      { kind: "session_turn", workspaceId: row.workspaceId, id: row.id },
    ]);
  } catch (error) {
    if (input.distinguishAuthorityCopyFailure) throw new SessionTurnAuthorityCopyError(error);
    throw error;
  }
  return row;
}
