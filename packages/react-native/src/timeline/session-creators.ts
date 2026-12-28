import { railRowCreator, type CreatorRef } from "@opengeni/react/app/lib/creator-initials";
import {
  creatorNeedsLabel,
  memberLabels,
  resolveCreatorLabel,
  type MemberLabels,
  type MembersClient,
} from "@opengeni/react/app/lib/creator-names";
import { useCallback, useEffect, useMemo, useState } from "react";

/** What a list row says about who started it; a restored title says nothing. */
type CreatedRow = {
  workspaceId: string;
  parentSessionId: string | null;
  createdBy?: CreatorRef | undefined;
};

function creatorOfRow(session: CreatedRow): CreatorRef | null {
  return session.createdBy
    ? railRowCreator({ parentSessionId: session.parentSessionId, createdBy: session.createdBy })
    : null;
}

/**
 * Who started each chat of a list, by the web sidebar's rule: top-level chats
 * only, a person frozen without a name filled in from the signed-in person or
 * the workspace's members. Members are read once per workspace, and only when
 * a chat on the list needs them; a read that failed is tried again when the
 * list changes, at most once a minute.
 */
export function useSessionCreators(input: {
  client: MembersClient;
  workspaceId: string | null;
  /** The signed-in person. */
  self: { subjectId: string; subjectLabel?: string | undefined } | null;
  sessions: readonly CreatedRow[];
}): (session: CreatedRow) => CreatorRef | null {
  const { client, workspaceId, self, sessions } = input;
  const needed = useMemo(
    () =>
      sessions.some(
        (session) =>
          session.workspaceId === workspaceId &&
          creatorNeedsLabel(resolveCreatorLabel(creatorOfRow(session), self, null)),
      ),
    [self, sessions, workspaceId],
  );
  const [loaded, setLoaded] = useState<{ workspaceId: string; labels: MemberLabels } | null>(null);
  useEffect(() => {
    if (!needed || !workspaceId) return;
    let live = true;
    void memberLabels(client, workspaceId).then((labels) => {
      if (!live) return;
      setLoaded((current) =>
        current?.workspaceId === workspaceId && current.labels === labels
          ? current
          : { workspaceId, labels },
      );
    });
    return () => {
      live = false;
    };
  }, [client, needed, sessions, workspaceId]);
  return useCallback(
    (session: CreatedRow) =>
      resolveCreatorLabel(
        creatorOfRow(session),
        self,
        loaded?.workspaceId === session.workspaceId ? loaded.labels : null,
      ),
    [loaded, self],
  );
}
