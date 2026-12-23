import { ANSWER_NOT_USED_MESSAGE, type AnswerNotUsedError } from "../answer-not-used";
import { useOpenGeniText } from "../messages/runtime";
import { Notice } from "../ui/notice";
import { CopyButton } from "./copy-button";

/**
 * Says above the message box that a late answer wasn't used. The question leaves
 * the page at the same moment, so this keeps what the person typed until dismissed.
 */
export function AnswerNotUsedNotice({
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
            <CopyButton text={typed} reveal="always" />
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
