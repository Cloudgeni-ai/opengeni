import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { ANSWER_NOT_USED_MESSAGE, AnswerNotUsedError } from "../answer-not-used";
import type { UseHumanInputRequestsResult } from "../hooks/use-human-input";
import { useOpenGeniText } from "../messages/runtime";
import { Notice } from "../ui/notice";
import { CopyButton } from "./copy-button";
import { TooltipProvider } from "./tooltip";

type LateAnswer = {
  id: number;
  sessionId: string | null | undefined;
  error: AnswerNotUsedError;
};

/**
 * A chat's late answers, each kept until it is dismissed. They are taken out of
 * `mutationError`, which the next answer clears.
 */
export function useLateAnswers(
  sessionId: string | null | undefined,
  {
    mutationError,
    clearMutationError,
  }: Pick<UseHumanInputRequestsResult, "mutationError" | "clearMutationError">,
) {
  const [answers, setAnswers] = useState<LateAnswer[]>([]);
  const lastId = useRef(0);
  const add = useCallback(
    (error: AnswerNotUsedError) => {
      const answer = { id: ++lastId.current, sessionId, error };
      setAnswers((current) =>
        current.some((each) => each.error === error) ? current : [...current, answer],
      );
    },
    [sessionId],
  );
  // Before paint, so the notice never blinks.
  useLayoutEffect(() => {
    if (!(mutationError instanceof AnswerNotUsedError)) return;
    add(mutationError);
    clearMutationError();
  }, [add, clearMutationError, mutationError]);
  const shown = answers.filter((each) => each.sessionId === sessionId);
  return {
    add,
    /** A failed send that belongs on the question's own card. */
    cardError: mutationError instanceof AnswerNotUsedError ? null : mutationError,
    notices:
      shown.length > 0
        ? shown.map((answer) => (
            <AnswerNotUsedNotice
              key={answer.id}
              error={answer.error}
              onDismiss={() => setAnswers((current) => current.filter((each) => each !== answer))}
            />
          ))
        : null,
  };
}

/**
 * Says above the message box that a late answer wasn't used. The question leaves
 * the page at the same moment, so this keeps what the person typed until dismissed.
 */
function AnswerNotUsedNotice({
  error,
  onDismiss,
}: {
  error: AnswerNotUsedError;
  onDismiss: () => void;
}) {
  const t = useOpenGeniText();
  const typed = error.typed.join("\n");
  return (
    <Notice
      className="mx-auto w-full max-w-3xl"
      tone="waiting"
      live="assertive"
      title={t(ANSWER_NOT_USED_MESSAGE[error.reason])}
      action={
        typed ? (
          // Level with the close button next to it.
          <span className="-my-1 flex">
            {/* An embedded chat has no tooltip provider here. */}
            <TooltipProvider delayDuration={300}>
              <CopyButton text={typed} reveal="always" />
            </TooltipProvider>
          </span>
        ) : undefined
      }
      onDismiss={onDismiss}
    >
      {typed ? (
        // About three lines, then it scrolls: a long answer can't fill a phone.
        <span className="block max-h-15 overflow-y-auto whitespace-pre-wrap">
          {t("humanInput.youWrote", { text: typed })}
        </span>
      ) : null}
    </Notice>
  );
}
