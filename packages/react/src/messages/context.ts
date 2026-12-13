import { createContext } from "react";
import type { OpenGeniText } from "./runtime";

/**
 * The nearest messages provider's text, locale and product name; null outside
 * every provider, which means English. Kept apart from the runtime so a lazily
 * loaded part can read the host's words without loading the English catalog.
 */
export type MessagesContextValue = {
  text: OpenGeniText;
  locale: string | undefined;
  productName: string;
};

export const MessagesContext = createContext<MessagesContextValue | null>(null);
