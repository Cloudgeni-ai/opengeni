import type { UserMessageEventInput } from "../types";
import type { OpenGeniRequestOptions } from "./options";

export function sessionPath(workspaceId: string, sessionId: string): string {
  return `/v1/workspaces/${workspaceId}/sessions/${sessionId}`;
}

/** Narrowing filters for BrowserSession/ComputerSession inventories. Filters
 *  never grant access; omitted filters return the complete workspace history. */
export type InteractionSessionListOptions = OpenGeniRequestOptions & {
  /** Only sessions associated with this agent session. */
  associatedSessionId?: string | undefined;
  /** false omits ended and failed sessions. */
  includeTerminal?: boolean | undefined;
};

export function interactionSessionListQuery(options: InteractionSessionListOptions): {
  query: Record<string, string>;
  request: OpenGeniRequestOptions;
} {
  const { associatedSessionId, includeTerminal, ...request } = options;
  return {
    query: {
      ...(associatedSessionId ? { associatedSessionId } : {}),
      ...(includeTerminal !== undefined ? { includeTerminal: String(includeTerminal) } : {}),
    },
    request,
  };
}

/** Follow-up prompt fields accepted by both queue and Steer. Session tools are updated separately. */
export type SendMessageInput = UserMessageEventInput["payload"] & {
  clientEventId?: string;
};

export function assertNoMessageTools(input: object): void {
  if (Object.prototype.hasOwnProperty.call(input, "tools")) {
    throw new TypeError(
      "Message-level tools are not supported; update the session tool policy before sending.",
    );
  }
}

export function eventPageQuery(options: {
  limit?: number;
  cursor?: string;
}): Record<string, string> {
  return {
    ...(options.limit !== undefined ? { limit: String(options.limit) } : {}),
    ...(options.cursor ? { cursor: options.cursor } : {}),
  };
}
