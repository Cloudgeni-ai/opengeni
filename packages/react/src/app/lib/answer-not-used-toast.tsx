import { useEffect } from "react";
import { ANSWER_NOT_USED_MESSAGE, AnswerNotUsedError } from "../../answer-not-used";
import type { UseHumanInputRequestsResult } from "../../hooks/use-human-input";
import { copyTextToClipboard } from "../../lib/clipboard";
import { useOpenGeniText } from "../../messages/runtime";
import { toast } from "./toast";

/**
 * Says that a late answer wasn't used. The question leaves the page at the same
 * moment, so this stays until dismissed and keeps what the person typed.
 */
export function useAnswerNotUsedToast({
  mutationError,
  clearMutationError,
}: Pick<UseHumanInputRequestsResult, "mutationError" | "clearMutationError">): void {
  const t = useOpenGeniText();
  useEffect(() => {
    if (!(mutationError instanceof AnswerNotUsedError)) return;
    const typed = mutationError.typed.join("\n");
    toast.error(t(ANSWER_NOT_USED_MESSAGE[mutationError.reason]), {
      duration: Number.POSITIVE_INFINITY,
      closeButton: true,
      ...(typed
        ? {
            // About three lines, then it scrolls: a long answer can't fill a phone.
            description: (
              <span className="block max-h-15 overflow-y-auto whitespace-pre-wrap break-words">
                {t("humanInput.youWrote", { text: typed })}
              </span>
            ),
            action: {
              label: t("copyButton.copy"),
              onClick: (event) => {
                // A click on an action dismisses its toast. Keep the only copy
                // of the text until the clipboard has it.
                event.preventDefault();
                void copyTextToClipboard(typed).then((copied) => {
                  if (copied) toast.success(t("copyButton.copied"));
                });
              },
            },
          }
        : {}),
    });
    clearMutationError();
  }, [clearMutationError, mutationError, t]);
}
