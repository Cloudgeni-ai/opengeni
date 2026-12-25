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
/** A pin the server just saved. Each change is its own object, the same one for every listener. */
export type AppPinChange = { readonly appId: string; readonly pinned: boolean };
type AppPinListener = (workspaceId: string, change: AppPinChange) => unknown;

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
  const change: AppPinChange = { appId: item.id, pinned };
  await Promise.allSettled([...listeners].map((listener) => listener(workspaceId, change)));
}

/**
 * Hear when an app is pinned or unpinned in this workspace: show the new value
 * at once (a read may fail), then read again.
 */
export function useAppPinChanges(
  workspaceId: string,
  changed: (change: AppPinChange) => unknown,
): void {
  const latest = useRef(changed);
  latest.current = changed;
  useEffect(() => {
    const listener: AppPinListener = (changedWorkspaceId, change) =>
      changedWorkspaceId === workspaceId ? latest.current(change) : undefined;
    listeners.add(listener);
    return () => void listeners.delete(listener);
  }, [workspaceId]);
}
