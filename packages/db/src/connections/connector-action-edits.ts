import { createHash } from "node:crypto";
import {
  checkToolReviewEdits,
  decodeReviewArguments,
  editableEmailToolSends,
  editableReviewEmail,
  hasToolReviewEdits,
  resolveWorkspaceDecisionCardsEnabled,
  stableJson,
  type ToolReviewEditedFields,
  type ToolReviewEdits,
  toolReviewEditProblemText,
} from "@opengeni/contracts";
import { and, eq } from "drizzle-orm";
import { connectorActionFingerprint } from "../connector-action-fingerprint";
import type { Database } from "../database";
import * as schema from "../schema";
import { withReadableNames } from "./readable-email-names";

/** Why a person's version of an action was refused: nothing was decided. */
export class ApprovalEditsRefusedError extends Error {
  override readonly name = "ApprovalEditsRefusedError";
  constructor(
    /** `stale`: it was written for another version of the action. */
    readonly code: "not_editable" | "not_a_person" | "stale" | "invalid",
    message: string,
  ) {
    super(message);
  }
}

/** One fixed name for a submitted version, so a repeated decision is recognized. */
export function approvalEditsDigest(edits: ToolReviewEdits): string {
  return createHash("sha256").update(stableJson(edits.fields), "utf8").digest("hex");
}

/**
 * The person's version of a waiting action, checked against the action itself
 * while its row is locked, as the columns to store with the approval; null
 * when they changed nothing. Runs in the transaction that takes the decision,
 * so a decision is never recorded without the version it approved.
 */
export async function approvedActionEditsInTransaction(
  tx: Database,
  input: {
    workspaceId: string;
    sessionId: string;
    turnId: string;
    approvalId: string;
    edits: ToolReviewEdits;
    /** Pressed by a person signed in to the app, never a key or an agent. */
    byPerson: boolean;
  },
): Promise<{
  approvedEdits: ToolReviewEditedFields;
  actionFingerprint: string;
  callFingerprint: string;
} | null> {
  if (!input.byPerson) {
    throw new ApprovalEditsRefusedError(
      "not_a_person",
      "Only a person signed in to the app can change an action before approving it",
    );
  }
  const requests = schema.connectorActionRequests;
  const [request] = await tx
    .select()
    .from(requests)
    .where(
      and(
        eq(requests.workspaceId, input.workspaceId),
        eq(requests.sessionId, input.sessionId),
        eq(requests.turnId, input.turnId),
        eq(requests.approvalId, input.approvalId),
        eq(requests.status, "pending"),
      ),
    )
    .for("update")
    .limit(1);
  const [workspace] = await tx
    .select({ settings: schema.workspaces.settings })
    .from(schema.workspaces)
    .where(eq(schema.workspaces.id, input.workspaceId))
    .limit(1);
  const editable =
    request && request.inputRound === 0 && resolveWorkspaceDecisionCardsEnabled(workspace?.settings)
      ? editableReviewEmail(
          request.toolName,
          request.reviewArguments,
          // As the card showed it to the person who changed it.
          request.reviewContext ? withReadableNames(request.reviewContext) : undefined,
        )
      : undefined;
  if (!request || !editable) {
    throw new ApprovalEditsRefusedError(
      "not_editable",
      "This action can only be approved or declined as it is",
    );
  }
  if (request.actionFingerprint !== input.edits.actionDigest) {
    throw new ApprovalEditsRefusedError(
      "stale",
      "This action changed after you opened it. Read it again before you approve it.",
    );
  }
  const checked = checkToolReviewEdits(editable, input.edits.fields, {
    sends: editableEmailToolSends(request.toolName),
  });
  if (!checked.ok) {
    throw new ApprovalEditsRefusedError("invalid", toolReviewEditProblemText(checked.problem));
  }
  if (!hasToolReviewEdits(checked.fields)) return null;
  return {
    approvedEdits: checked.fields,
    callFingerprint: request.actionFingerprint,
    actionFingerprint: connectorActionFingerprint({
      ...request,
      arguments: {
        call: decodeReviewArguments(request.reviewArguments),
        approvedEdits: checked.fields,
      },
    }),
  };
}
