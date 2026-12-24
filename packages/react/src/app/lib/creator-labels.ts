/**
 * Names for creators frozen without one, read when a row is drawn.
 *
 * Chats started outside the app (Slack, Teams, an API call for someone)
 * before their creator's label was frozen at creation carry only a subject
 * id. The sidebar never shows an id fragment, so such a person is named here:
 * the signed-in person from their own access context (the label the app
 * freezes for them), anyone else from the workspace's members. One members
 * read per workspace is shared by every row. Display only.
 */
import { useCallback, useEffect, useState } from "react";

import { useOptionalAppContext } from "../app-context";
import type { CreatorRef } from "./creator-initials";
import {
  creatorNeedsLabel,
  forgetCreatorLabels,
  memberLabels,
  resolveCreatorLabel,
  type MemberLabels,
} from "./creator-names";

export { creatorNeedsLabel, forgetCreatorLabels, resolveCreatorLabel };

/**
 * Names for many creators at once, for views over a list (such as grouping
 * the sidebar by creator): a function that fills in each unlabeled person's
 * name, reading the workspace's members only when `needed`.
 */
export function useCreatorLabelResolver(
  workspaceId: string,
  needed: boolean,
): (createdBy: CreatorRef) => CreatorRef {
  const context = useOptionalAppContext();
  const self = context?.accessContext ?? null;
  const client = needed ? (context?.client ?? null) : null;
  const [loaded, setLoaded] = useState<{ workspaceId: string; labels: MemberLabels } | null>(null);
  useEffect(() => {
    if (!client || typeof client.listWorkspaceMembers !== "function") return;
    let live = true;
    void memberLabels(client, workspaceId).then((labels) => {
      if (live) setLoaded({ workspaceId, labels });
    });
    return () => {
      live = false;
    };
  }, [client, workspaceId]);
  const members = loaded?.workspaceId === workspaceId ? loaded.labels : null;
  return useCallback(
    (createdBy: CreatorRef) => resolveCreatorLabel(createdBy, self, members) ?? createdBy,
    [self, members],
  );
}

/** {@link resolveCreatorLabel} for a row in a workspace, reading members only when needed. */
export function useResolvedCreator(
  workspaceId: string,
  createdBy: CreatorRef | null,
): CreatorRef | null {
  const context = useOptionalAppContext();
  // Nothing to resolve reads nothing, so hosts without a viewer still render.
  const self = createdBy ? (context?.accessContext ?? null) : null;
  const ownMatch =
    createdBy !== null &&
    self !== null &&
    self.subjectId === createdBy.subjectId &&
    Boolean(self.subjectLabel?.trim());
  const needsMembers = creatorNeedsLabel(createdBy) && !ownMatch;
  const client = needsMembers ? (context?.client ?? null) : null;
  const [loaded, setLoaded] = useState<{ workspaceId: string; labels: MemberLabels } | null>(null);
  useEffect(() => {
    if (!client || typeof client.listWorkspaceMembers !== "function") return;
    let live = true;
    void memberLabels(client, workspaceId).then((labels) => {
      if (live) setLoaded({ workspaceId, labels });
    });
    return () => {
      live = false;
    };
  }, [client, workspaceId]);
  const members = loaded?.workspaceId === workspaceId ? loaded.labels : null;
  return resolveCreatorLabel(createdBy, self, members);
}
