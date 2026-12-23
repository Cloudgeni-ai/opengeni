import { useCallback, useState } from "react";
import { AnswerNotUsedError } from "../../../answer-not-used";
import { AnswerNotUsedNotice } from "../../../components/answer-not-used-notice";
import type { UseHumanInputRequestsResult } from "../../../hooks/use-human-input";

/**
 * The chat page's notice for a late answer, to its own question or to one of a
 * sub-session (whose card is gone by then). It belongs to the chat it was given in.
 */
export function useAnswerNotUsedNotice(
  sessionId: string,
  {
    mutationError,
    clearMutationError,
  }: Pick<UseHumanInputRequestsResult, "mutationError" | "clearMutationError">,
  /** Inside the already padded status row (phones), not above it. */
  inRow: boolean,
) {
  const [subSession, setSubSession] = useState<{
    sessionId: string;
    error: AnswerNotUsedError;
  } | null>(null);
  const showAnswerNotUsed = useCallback(
    (error: AnswerNotUsedError) => setSubSession({ sessionId, error }),
    [sessionId],
  );
  const own = mutationError instanceof AnswerNotUsedError ? mutationError : null;
  const fromSubSession = subSession?.sessionId === sessionId ? subSession.error : null;
  return {
    showAnswerNotUsed,
    /** A failed send that belongs on the question's own card. */
    humanInputError: own ? undefined : mutationError?.message,
    answerNotUsedNotice:
      own || fromSubSession ? (
        <div
          className={
            inRow ? "flex flex-col gap-2 pb-2" : "flex shrink-0 flex-col gap-2 px-4 py-2 sm:px-6"
          }
        >
          {fromSubSession ? (
            <AnswerNotUsedNotice error={fromSubSession} onDismiss={() => setSubSession(null)} />
          ) : null}
          {own ? <AnswerNotUsedNotice error={own} onDismiss={clearMutationError} /> : null}
        </div>
      ) : null,
  };
}
