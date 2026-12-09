import type { SessionTurnSource } from "@opengeni/contracts";
import type { Database } from "./database";
import { withLosslessContentWriteVersion } from "./lossless-json";
import { sessionTurns } from "./schema";
import { copySubscriptionAuthorityCompatInTransaction } from "./subscription-core-acceptance-authority";
import { initiatorColumns, type FrozenTurnInitiator } from "./turn-initiator";

type TurnInsert = typeof sessionTurns.$inferInsert;
type AuthorityColumns =
  | "initiatingHumanSubjectId"
  | "personalConnectionDelegations"
  | "mcpAccountBindings"
  | "connectionAccountIntent"
  | "xaiProviderAccountAuthoritySnapshot"
  | "claudeProviderAccountAuthoritySnapshot"
  | "subscriptionAuthority";

type TurnCreationInput = Omit<
  TurnInsert,
  AuthorityColumns | "initiatorKind" | "initiatorSubjectId" | "initiatorContext" | "source"
> & {
  source: SessionTurnSource;
  initiator: FrozenTurnInitiator;
} & Required<Pick<TurnInsert, AuthorityColumns>>;

// Compaction may retry only its insert with narrower account authority, not
// treat a failure to copy an already accepted authority receipt as refusal.
export class SessionTurnCompatibilityReceiptError extends Error {
  constructor(cause: unknown) {
    super("Failed to copy accepted turn authority", { cause });
  }
}

/**
 * The sole logical turn writer, after the caller has authenticated the exact
 * source and frozen its authority under the appropriate admission locks. In
 * particular, a null subscription snapshot means no provider supplied v2
 * authority; the writer must not resolve a current user's credentials for it.
 * Any delivered source updates must already be associated with the turn so
 * the compatibility receipt can verify the same causal input at commit.
 */
export async function insertSessionTurnInTransaction(
  tx: Database,
  { initiator, ...input }: TurnCreationInput,
  options: { distinguishCompatibilityReceiptError?: boolean } = {},
): Promise<typeof sessionTurns.$inferSelect> {
  const [turn] = await tx
    .insert(sessionTurns)
    .values(
      withLosslessContentWriteVersion(
        { ...input, ...initiatorColumns(initiator) },
        "prompt",
        "promptCodecVersion",
      ),
    )
    .returning();
  if (!turn) throw new Error("Failed to create session turn");
  try {
    await copySubscriptionAuthorityCompatInTransaction(tx, [
      { kind: "session_turn", workspaceId: turn.workspaceId, id: turn.id },
    ]);
  } catch (error) {
    if (options.distinguishCompatibilityReceiptError) {
      throw new SessionTurnCompatibilityReceiptError(error);
    }
    throw error;
  }
  return turn;
}
