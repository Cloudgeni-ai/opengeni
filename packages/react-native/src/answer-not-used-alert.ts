import { useOpenGeniText } from "@opengeni/react/messages";
import {
  ANSWER_NOT_USED_MESSAGE,
  AnswerNotUsedError,
  type UseHumanInputRequestsResult,
} from "@opengeni/react/session";
import { useEffect } from "react";
import { Alert } from "react-native";

/**
 * Says once that an answer came too late to be used. The question's card, which
 * shows other failures, is gone by then.
 */
export function useAnswerNotUsedAlert({
  mutationError,
  clearMutationError,
}: Pick<UseHumanInputRequestsResult, "mutationError" | "clearMutationError">): void {
  const t = useOpenGeniText();
  useEffect(() => {
    if (!(mutationError instanceof AnswerNotUsedError)) return;
    Alert.alert(
      t(ANSWER_NOT_USED_MESSAGE[mutationError.reason]),
      mutationError.typed.length > 0
        ? t("humanInput.youWrote", { text: mutationError.typed.join("\n") })
        : undefined,
    );
    clearMutationError();
  }, [mutationError, clearMutationError, t]);
}
