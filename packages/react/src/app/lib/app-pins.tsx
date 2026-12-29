import type { ArtifactCatalogItem, SessionAvatar, WorkspaceArtifact } from "@opengeni/sdk";
import { useEffect, useRef } from "react";

import type { AppChange } from "./app-change";
import { invalidateArtifactCatalog } from "./use-artifact-catalog";

/**
 * An app has one pin and one icon, shared by the workspace. Every place that
 * shows them (the app's page, Apps, the sidebar) changes them here and hears
 * of each change, so they agree at once.
 */
type AppPinClient = {
  updateArtifactPin: (
    workspaceId: string,
    kind: ArtifactCatalogItem["kind"],
    artifactId: string,
    pinned: boolean,
  ) => Promise<unknown>;
};
type AppAvatarClient = {
  updateWorkspaceArtifactAvatar: (
    workspaceId: string,
    artifactId: string,
    request: { avatar: SessionAvatar | null },
  ) => Promise<{ artifact: WorkspaceArtifact }>;
};
type AppListener = (workspaceId: string, change: AppChange) => unknown;

const listeners = new Set<AppListener>();

/** Pins or unpins an artifact; for an app, resolves once every open view of the pin has it. */
export async function updatePin(
  client: AppPinClient,
  workspaceId: string,
  item: Pick<ArtifactCatalogItem, "kind" | "id">,
  pinned: boolean,
): Promise<void> {
  await client.updateArtifactPin(workspaceId, item.kind, item.id, pinned);
  if (item.kind === "site") await appChanged(client, workspaceId, { appId: item.id, pinned });
}

/** Sets an app's icon, or removes it with null; resolves once every open view has it. */
export async function updateAppAvatar(
  client: AppAvatarClient,
  workspaceId: string,
  appId: string,
  avatar: SessionAvatar | null,
): Promise<WorkspaceArtifact> {
  const { artifact } = await client.updateWorkspaceArtifactAvatar(workspaceId, appId, { avatar });
  await appChanged(client, workspaceId, { appId, avatar: artifact.avatar ?? null });
  return artifact;
}

async function appChanged(client: object, workspaceId: string, change: AppChange): Promise<void> {
  invalidateArtifactCatalog(client, workspaceId);
  await Promise.allSettled([...listeners].map((listener) => listener(workspaceId, change)));
}

/**
 * Hear when an app's pin or icon changes in this workspace: show the new value
 * at once (a read may fail), then read again.
 */
export function useAppChanges(workspaceId: string, changed: (change: AppChange) => unknown): void {
  const latest = useRef(changed);
  latest.current = changed;
  useEffect(() => {
    const listener: AppListener = (changedWorkspaceId, change) =>
      changedWorkspaceId === workspaceId ? latest.current(change) : undefined;
    listeners.add(listener);
    return () => void listeners.delete(listener);
  }, [workspaceId]);
}
