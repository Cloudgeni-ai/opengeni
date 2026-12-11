import { useEffect, useRef } from "react";

type Visibility = "private" | "workspace";

/**
 * A project chosen for a new chat that a read of the project list on this
 * visit doesn't have (it was deleted) is deselected. A list cached from
 * earlier never decides that: it may predate the project.
 */
export function useDeselectMissingProject({
  selectedProjectId,
  listed,
  projects,
  deselectProject,
}: {
  selectedProjectId: string | null;
  /** Whether the project list has been read on this visit. */
  listed: boolean;
  projects: readonly { id: string }[];
  deselectProject: () => void;
}): void {
  const deselect = useRef(deselectProject);
  deselect.current = deselectProject;
  useEffect(() => {
    if (
      selectedProjectId !== null &&
      listed &&
      !projects.some((project) => project.id === selectedProjectId)
    ) {
      deselect.current();
    }
  }, [listed, projects, selectedProjectId]);
}

/**
 * An Only me project holds only Only me chats, so choosing one makes the new
 * chat Only me, also when a saved draft restores a shared audience after the
 * project list has loaded. Where Only me is off, its Only me projects take no
 * new chats: the project is deselected instead.
 */
export function useOnlyMeProjectAudience({
  projectOnlyMe,
  capabilitiesKnown,
  canCreatePrivate,
  visibility,
  setVisibility,
  deselectProject,
}: {
  projectOnlyMe: boolean;
  /** Whether this workspace's Only me setting has loaded. */
  capabilitiesKnown: boolean;
  canCreatePrivate: boolean;
  visibility: Visibility;
  setVisibility: (visibility: Visibility) => void;
  deselectProject: () => void;
}): void {
  const actions = useRef({ setVisibility, deselectProject });
  actions.current = { setVisibility, deselectProject };
  useEffect(() => {
    if (!projectOnlyMe || !capabilitiesKnown) return;
    if (!canCreatePrivate) {
      actions.current.deselectProject();
      return;
    }
    if (visibility !== "private") actions.current.setVisibility("private");
  }, [canCreatePrivate, capabilitiesKnown, projectOnlyMe, visibility]);
}
