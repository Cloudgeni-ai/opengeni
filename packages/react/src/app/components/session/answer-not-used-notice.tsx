import { useLateAnswers } from "../../../components/answer-not-used-notice";
import { secretAnswerRefusalText } from "../../../human-input-model";
import type { UseHumanInputRequestsResult } from "../../../hooks/use-human-input";

/**
 * The chat page's notices for late answers, to its own questions or to those of
 * a sub-session (whose card is gone by then). They belong to the chat they were
 * given in.
 */
export function useAnswerNotUsedNotice(
  sessionId: string,
  humanInput: Pick<UseHumanInputRequestsResult, "mutationError" | "clearMutationError">,
  /** Inside the already padded status row (phones), not above it. */
  inRow: boolean,
) {
  const { add, cardError, notices } = useLateAnswers(sessionId, humanInput);
  return {
    showAnswerNotUsed: add,
    humanInputError: secretAnswerRefusalText(cardError) ?? cardError?.message,
    answerNotUsedNotice: notices ? (
      <div
        className={
          inRow ? "flex flex-col gap-2 pb-2" : "flex shrink-0 flex-col gap-2 px-4 py-2 sm:px-6"
        }
      >
        {notices}
      </div>
    ) : null,
  };
}
