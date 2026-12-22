import {
  type AccessGrantAuthorization,
  type ApiRouteDeps,
  MissingPermissionRefusal,
  WORKSPACE_SETTINGS_REFUSAL,
  requireAccessGrantAuthorization,
  workspaceSettingsAuthorized,
} from "@opengeni/core";

export type ConnectPermission = Parameters<typeof requireAccessGrantAuthorization>[3] & string;

/** For the setups whose start step ran the full workspace settings check. */
export const PERSONAL_OWNER_SETTINGS = { personalOwnerSettings: true } as const;

/** {@link requireAccessGrantAuthorization} for a Connect step's permission. */
export async function requireConnectAuthorization(
  c: Parameters<typeof requireAccessGrantAuthorization>[0],
  deps: ApiRouteDeps,
  workspaceId: string,
  permission: ConnectPermission,
): Promise<AccessGrantAuthorization> {
  if (permission !== "workspace:admin") {
    return await requireAccessGrantAuthorization(c, deps, workspaceId, permission);
  }
  const authorization = await requireAccessGrantAuthorization(
    c,
    deps,
    workspaceId,
    "workspace:read",
  );
  if (await workspaceSettingsAuthorized(deps, authorization, workspaceId)) return authorization;
  throw new MissingPermissionRefusal("workspace:admin", {
    message: WORKSPACE_SETTINGS_REFUSAL,
  });
}
