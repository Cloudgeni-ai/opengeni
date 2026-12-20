import { useCallback, useContext, useRef } from "react";
import { useOpenGeniText } from "../messages/runtime";
import { ErrorMessageContext } from "./error-message-context";
import { errorMessageText } from "./error-message-text";

export { ErrorMessageContext, type ErrorMessageFormatter } from "./error-message-context";

const originalCauses = new WeakMap<Error, unknown>();

/** Keep existing Error-typed state while retaining non-Error rejections privately. */
export function normalizeError(cause: unknown): Error {
  if (cause instanceof Error) return cause;
  const error = new Error(String(cause));
  originalCauses.set(error, cause);
  return error;
}

/**
 * Presentation only: callers retain their errors and delivery/retry state.
 * The default copy is `formatErrorMessage`'s sentence in the nearest message
 * catalog; the host's `formatError` may replace it, and falls back to it when
 * it returns nothing.
 */
export function useErrorMessage(): (error: unknown, defaultMessage?: string) => string {
  const formatter = useContext(ErrorMessageContext);
  const formatterRef = useRef(formatter);
  formatterRef.current = formatter;
  const t = useOpenGeniText();
  const textRef = useRef(t);
  textRef.current = t;
  return useCallback((error, fallback) => {
    const original =
      error instanceof Error && originalCauses.has(error) ? originalCauses.get(error) : error;
    const defaultMessage = fallback ?? errorMessageText(textRef.current, original);
    try {
      const message = formatterRef.current?.(original, defaultMessage);
      return typeof message === "string" && message ? message : defaultMessage;
    } catch {
      // Host presentation must never interrupt delivery-state settlement or
      // cause an already-started mutation to be retried.
      return defaultMessage;
    }
  }, []);
}
