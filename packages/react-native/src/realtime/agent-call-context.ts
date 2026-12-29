import { createContext, useContext } from "react";

/*
 * The call context on its own, so screens that only start or prepare calls
 * (the composer) need none of the call machinery.
 */

export type NativeAgentCallContextValue = {
  /** The session on a call, if any. A call that failed is over and names none. */
  sessionId: string | null;
  /**
   * That call is live or reconnecting (not still connecting, ending or
   * failed). A chat hides Stop meanwhile: the call's own controls own it.
   */
  live?: boolean | undefined;
  /**
   * Call the agent in this session (or bring its call back to the front; for
   * a call that failed while hidden, that shows why).
   * `workspaceId` names the session's workspace when it is not the provider's
   * current one, for example a session opened from a link.
   */
  callSession(sessionId: string, workspaceId?: string): void;
  /**
   * A call from outside the app: `sessionId`, or wherever the host sends
   * outside calls. `workspaceId` names the session's workspace when it may not
   * be the current one (a voice command, a link); it must belong to the
   * signed-in account, whose client makes every request.
   */
  callFromOutside(sessionId: string | null, workspaceId?: string | null): Promise<void>;
  /**
   * Hide the on-call pill while a screen shows this session's conversation
   * (its own call button already returns to the call). Returns the release.
   */
  hidePillFor: (sessionId: string) => () => void;
  /**
   * A screen shows this session's call button: on voice models whose route
   * can (see `prepareCalls`), its call is prepared in advance so it starts
   * faster. Nothing starts, rings or is billed, and the microphone is not
   * opened. The composer does this when its `call` names the session.
   * Returns the release; the latest screen wins.
   */
  prepareCall: (sessionId: string, workspaceId?: string) => () => void;
};

export const NativeAgentCallContext = createContext<NativeAgentCallContextValue>({
  sessionId: null,
  live: false,
  callSession: () => undefined,
  callFromOutside: async () => undefined,
  hidePillFor: () => () => undefined,
  prepareCall: () => () => undefined,
});

/** The app's call: who is on it, and starting one from a session or from outside. */
export function useNativeAgentCall(): NativeAgentCallContextValue {
  return useContext(NativeAgentCallContext);
}
