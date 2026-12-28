import type {
  ChatClient,
  SessionEvent,
  SessionEventListOptions,
  SessionEventPage,
} from "@opengeni/sdk";
import type { EmbeddedSessionClientLike } from "../../client";

type StepPage = {
  events: SessionEvent[];
  hasMore: boolean | null;
  /** The server's conversation-filter announcement; undefined when unseen. */
  conversationFilter?: number | null;
};

export type EventPageClient = {
  listEventPage?: (
    workspaceId: string,
    sessionId: string,
    options: SessionEventListOptions,
  ) => Promise<SessionEventPage>;
};

/**
 * One bounded page. Uses the SDK's page read when the client has it, which
 * reports whether more rows remain; a compact page's length cannot.
 */
export async function readEventPage(
  client: EmbeddedSessionClientLike<ChatClient>,
  workspaceId: string,
  sessionId: string,
  options: SessionEventListOptions,
): Promise<StepPage> {
  const pageClient = client as EmbeddedSessionClientLike<ChatClient> & EventPageClient;
  if (typeof pageClient.listEventPage === "function") {
    const page = await pageClient.listEventPage(workspaceId, sessionId, options);
    return {
      events: page.events,
      hasMore: page.hasMore,
      // An SDK that predates the announcement reports nothing: treat it as none.
      conversationFilter: page.conversationFilter ?? null,
    };
  }
  return { events: await client.listEvents(workspaceId, sessionId, options), hasMore: null };
}
