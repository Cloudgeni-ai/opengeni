import type { ChatClient, ToolReviewEdits } from "@opengeni/sdk";
import type { McpElicitationAnswer, SessionControlResponse, SessionEvent } from "@opengeni/sdk";
import { useCallback, useLayoutEffect, useRef } from "react";
import { useEmbeddedSession, type EmbeddedSessionClientOverride } from "../session-context";
import { useMutationRunner } from "./internal";

export type UseSessionControlOptions = EmbeddedSessionClientOverride<ChatClient>;

/** How one approval decision reports a refusal. */
export type ApprovalDecisionOptions = {
  /**
   * Reject with the refusal instead of resolving `null`, so a caller deciding
   * several approvals can tell which ones failed and why. `error` is set either way.
   */
  throwOnError?: boolean | undefined;
  /** The person's own version of an email they approve (`ToolActionReview.editable`). */
  edits?: ToolReviewEdits | undefined;
  /**
   * Short facts your own card showed ("Who: Anna Berg"), the ones that
   * identify the request first: the chat's history names three of them beside
   * the answer. At most 12 are kept, with labels cut at 64 and values at 256
   * characters. Everyone in the chat can read them.
   */
  shownFacts?: Array<{ label: string; value: string }> | undefined;
};

/** Display text must never stop an answer, so it is cut to what the API accepts. */
function sendableFacts(facts: ApprovalDecisionOptions["shownFacts"]) {
  const cut = (text: string, max: number) => {
    const trimmed = text.trim();
    return trimmed.length <= max
      ? trimmed
      : `${trimmed.slice(0, max - 1).replace(/[\ud800-\udbff]$/, "")}…`;
  };
  return (facts ?? [])
    .map(({ label, value }) => ({ label: cut(label, 64), value: cut(value, 256) }))
    .filter((fact) => fact.label && fact.value)
    .slice(0, 12);
}

export type UseSessionControlResult = {
  pause: (reason?: string) => Promise<SessionControlResponse | null>;
  resume: (reason?: string) => Promise<SessionControlResponse | null>;
  controlling: boolean;
  /**
   * Approve a pending `requires_action` approval. An approval whose MCP server
   * asked a question (`elicitation`) sends `answer`: the answers and the
   * round they answer.
   */
  approve: (
    approvalId: string,
    message?: string,
    answer?: McpElicitationAnswer,
    options?: ApprovalDecisionOptions,
  ) => Promise<SessionEvent | null>;
  /** Reject a pending `requires_action` approval. */
  reject: (
    approvalId: string,
    message?: string,
    options?: ApprovalDecisionOptions,
  ) => Promise<SessionEvent | null>;
  /** True while an approval decision is in flight. */
  responding: boolean;
  error: Error | null;
  clearError: () => void;
};

/**
 * Session pause/resume and approval decisions. Pair with
 * `useSessionEvents` (for `session.requiresAction` payloads carrying the
 * `approvalId`) to render an approval bar.
 */
export function useSessionControl(
  sessionId: string | null | undefined,
  options: UseSessionControlOptions = {},
): UseSessionControlResult {
  const { client, workspaceId } = useEmbeddedSession(options);
  const approvalTargetKey = `${workspaceId}\u0000${sessionId ?? ""}`;
  const pendingApproval = useRef<{
    targetKey: string;
    decisionKey: string;
    clientEventId: string;
  } | null>(null);
  useLayoutEffect(() => {
    if (pendingApproval.current?.targetKey !== approvalTargetKey) {
      pendingApproval.current = null;
    }
  }, [approvalTargetKey]);
  const {
    run: runControl,
    mutating: controlling,
    mutationError: controlError,
    clearMutationError: clearControlError,
  } = useMutationRunner(approvalTargetKey);
  const {
    run: runApproval,
    mutating: responding,
    mutationError: approvalError,
    clearMutationError: clearApprovalError,
  } = useMutationRunner(approvalTargetKey);

  const pause = useCallback(
    async (reason?: string): Promise<SessionControlResponse | null> => {
      if (!sessionId) {
        return null;
      }
      return await runControl(() =>
        client.pauseSession(workspaceId, sessionId, reason !== undefined ? { reason } : {}),
      );
    },
    [client, workspaceId, sessionId, runControl],
  );

  const resume = useCallback(
    async (reason?: string): Promise<SessionControlResponse | null> => {
      if (!sessionId) return null;
      return await runControl(() =>
        client.resumeSession(workspaceId, sessionId, reason !== undefined ? { reason } : {}),
      );
    },
    [client, workspaceId, sessionId, runControl],
  );

  const decide = useCallback(
    async (
      approvalId: string,
      decision: "approve" | "reject",
      message?: string,
      answer?: McpElicitationAnswer,
      decisionOptions: ApprovalDecisionOptions = {},
    ): Promise<SessionEvent | null> => {
      if (!sessionId) {
        return null;
      }
      const decisionKey = JSON.stringify([
        approvalId,
        decision,
        message ?? null,
        answer ?? null,
        decisionOptions.edits ?? null,
      ]);
      if (pendingApproval.current?.decisionKey !== decisionKey) {
        pendingApproval.current = {
          targetKey: approvalTargetKey,
          decisionKey,
          clientEventId: crypto.randomUUID(),
        };
      }
      const clientEventId = pendingApproval.current.clientEventId;
      const shownFacts = sendableFacts(decisionOptions.shownFacts);
      let refusal: { cause: unknown } | null = null;
      const accepted = await runApproval(async () => {
        try {
          return await client.sendApprovalDecision(workspaceId, sessionId, {
            approvalId,
            decision,
            ...(message !== undefined ? { message } : {}),
            ...(answer !== undefined ? answer : {}),
            ...(decisionOptions.edits ? { edits: decisionOptions.edits } : {}),
            ...(shownFacts.length > 0 ? { shownFacts } : {}),
            clientEventId,
          });
        } catch (cause) {
          refusal = { cause };
          throw cause;
        }
      });
      if (decisionOptions.throwOnError && refusal) throw (refusal as { cause: unknown }).cause;
      if (
        accepted !== null &&
        pendingApproval.current?.targetKey === approvalTargetKey &&
        pendingApproval.current.clientEventId === clientEventId
      ) {
        pendingApproval.current = null;
      }
      return accepted;
    },
    [approvalTargetKey, client, workspaceId, sessionId, runApproval],
  );

  const approve = useCallback(
    async (
      approvalId: string,
      message?: string,
      answer?: McpElicitationAnswer,
      decisionOptions?: ApprovalDecisionOptions,
    ) => await decide(approvalId, "approve", message, answer, decisionOptions),
    [decide],
  );
  const reject = useCallback(
    async (approvalId: string, message?: string, decisionOptions?: ApprovalDecisionOptions) =>
      await decide(approvalId, "reject", message, undefined, decisionOptions),
    [decide],
  );

  const error = approvalError ?? controlError;
  const clearError = useCallback(() => {
    clearControlError();
    clearApprovalError();
  }, [clearControlError, clearApprovalError]);

  return {
    pause,
    resume,
    controlling,
    approve,
    reject,
    responding,
    error,
    clearError,
  };
}
