import type { Settings } from "./schema";

/** The retained-image byte limit for one workspace: its override, else the deployment default. */
export function retainedImageWorkspaceQuotaBytes(
  settings: Pick<
    Settings,
    "retainedImageWorkspaceQuotaBytes" | "retainedImageWorkspaceQuotaOverrides"
  >,
  workspaceId: string,
): number {
  return (
    settings.retainedImageWorkspaceQuotaOverrides[workspaceId.toLowerCase()] ??
    settings.retainedImageWorkspaceQuotaBytes
  );
}
