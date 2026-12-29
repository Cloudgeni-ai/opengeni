import { createContext } from "react";

/** Original diagnostic error and the library's neutral, state-aware display copy. */
export type ErrorMessageFormatter = (error: unknown, defaultMessage: string) => string | undefined;

/**
 * The host's error formatter, set by `OpenGeniMessagesProvider` (and so by
 * `OpenGeniProvider`). Kept apart from the hook so the messages runtime can
 * provide it without importing the hook's wording.
 */
export const ErrorMessageContext = createContext<ErrorMessageFormatter | undefined>(undefined);
