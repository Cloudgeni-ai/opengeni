// The page that shows the chat list on its own, beside its own conversation
// (see embed/session-list-panel). Null in the app, where the list opens the
// app's pages.
import { createContext, useContext } from "react";

export type SessionListHost = Readonly<{
  /** The host's address for a chat; without one, rows offer no "Copy link". */
  sessionHref?: ((sessionId: string) => string) | undefined;
}>;

export const SessionListHostContext = createContext<SessionListHost | null>(null);

export function useSessionListHost(): SessionListHost | null {
  return useContext(SessionListHostContext);
}
