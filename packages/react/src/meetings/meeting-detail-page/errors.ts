import { transcriptErrorText, transcriptNeedsCredits } from "../../recordings";
import type { OpenGeniText } from "../../messages/runtime";
import { apiErrorFacts, userErrorText } from "../../ui/api-error";

export function errorText(error: unknown): string | undefined {
  return error instanceof Error ? userErrorText(error) : undefined;
}

/**
 * Why transcribing again couldn't start. Where the host hides transcription
 * models, the server's own sentence, which can name one, is never shown.
 */
export function startErrorText(
  error: unknown,
  options: { msg: OpenGeniText; showModels: boolean; showPurchasePrompts: boolean },
): string | undefined {
  if (options.showModels) return errorText(error);
  const { code } = apiErrorFacts(error);
  return code && transcriptNeedsCredits(code)
    ? transcriptErrorText(code, options.msg, null, options.showPurchasePrompts, false)
    : options.msg("meetings.detailPage.tryAgainOrAskAnAdmin");
}

export function isNotFound(error: Error | null): boolean {
  return Boolean(error && /not found|404/iu.test(error.message));
}
