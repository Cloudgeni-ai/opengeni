// Who can see a chat, beside its title in the chat header and in the header of
// the chat beside it in a split. One source, so both say it the same way.
import { lazy, Suspense } from "react";
import type { ChatSession, SessionEvent } from "@opengeni/sdk";

import { useOptionalAppContext } from "../../app-context";
import { isPersonalWorkspace } from "../../lib/managed-self-context";
import {
  PrivateSessionIndicator,
  SessionVisibilityFace,
} from "../session/private-session-indicator";

const LazySessionTenancyRouteControl = lazy(() =>
  import("../session/session-tenancy-control").then(({ SessionTenancyRouteControl }) => ({
    default: SessionTenancyRouteControl,
  })),
);

const NO_EVENTS: SessionEvent[] = [];

/**
 * The chat's visibility: the access control (Only me / Workspace, opening the
 * access menu) when the chat has a tenancy record; while that control loads,
 * the same face read-only so nothing shifts. A Personal workspace chat has no
 * record but is still only its owner's: the read-only mark says so.
 */
export function SessionAccessSlot({
  session,
  events = NO_EVENTS,
}: {
  session: ChatSession;
  /** The chat's events, to follow a visibility change made elsewhere. */
  events?: SessionEvent[] | undefined;
}) {
  const context = useOptionalAppContext();
  if (session.tenancy) {
    return (
      <Suspense fallback={<SessionVisibilityFace visibility={session.tenancy.visibility} />}>
        <LazySessionTenancyRouteControl session={session} events={events} />
      </Suspense>
    );
  }
  if (
    context &&
    isPersonalWorkspace(
      context.workspaces.find((candidate) => candidate.id === session.workspaceId) ?? null,
      context.managedSelfContext,
    )
  ) {
    // Without a tenancy record there is no access control to show, but a
    // Personal workspace chat is still private: say so, read-only.
    return <PrivateSessionIndicator />;
  }
  return null;
}
