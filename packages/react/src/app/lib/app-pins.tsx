import type { ArtifactCatalogItem } from "@opengeni/sdk";
import { useEffect, useRef } from "react";

import { invalidateArtifactCatalog } from "./use-artifact-catalog";

/**
 * An app has one pin, shared by the workspace. Every place that shows it (the
 * app's page, Apps, the sidebar) changes it here and hears of each change, so
 * they agree at once.
 */
type AppPinClient = {
  updateArtifactPin: (
    workspaceId: string,
    kind: ArtifactCatalogItem["kind"],
    artifactId: string,
    pinned: boolean,
  ) => Promise<unknown>;
};
type AppPinListener = (workspaceId: string, appId: string) => unknown;

const listeners = new Set<AppPinListener>();

/** Pins or unpins an artifact; for an app, resolves once every open view of the pin has it. */
export async function updatePin(
  client: AppPinClient,
  workspaceId: string,
  item: Pick<ArtifactCatalogItem, "kind" | "id">,
  pinned: boolean,
): Promise<void> {
  await client.updateArtifactPin(workspaceId, item.kind, item.id, pinned);
  if (item.kind !== "site") return;
  invalidateArtifactCatalog(client, workspaceId);
  await Promise.allSettled([...listeners].map((listener) => listener(workspaceId, item.id)));
}

/** Read again when an app is pinned or unpinned in this workspace. */
export function useAppPinChanges(workspaceId: string, refresh: (appId: string) => unknown): void {
  const latest = useRef(refresh);
  latest.current = refresh;
  useEffect(() => {
    const listener: AppPinListener = (changedWorkspaceId, appId) =>
      changedWorkspaceId === workspaceId ? latest.current(appId) : undefined;
    listeners.add(listener);
    return () => void listeners.delete(listener);
  }, [workspaceId]);
}
