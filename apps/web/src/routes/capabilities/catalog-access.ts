import {
  canAddWorkspaceIntegrations,
  canChangeWorkspaceIntegrations,
  canManageWorkspaceIntegrations,
} from "@opengeni/react/app/lib/permissions";
import { parseReturnTo, returnToOf } from "@opengeni/react/app/lib/return-to";
import type { AccessContext } from "@opengeni/react/app/types";

/**
 * What the viewer may do with plugins and API integrations here, matching the
 * API: members add (unless their organization keeps that for admins) and
 * remove; changing what is already set up stays with integration admins.
 */
export function apiIntegrationAccess(
  accessContext: AccessContext | null,
  workspaceId: string,
  memberIntegrationSetup?: "members" | "admins",
): { add: boolean; manage: boolean; change: boolean } {
  return {
    add: canAddWorkspaceIntegrations(accessContext, workspaceId, memberIntegrationSetup),
    manage: canManageWorkspaceIntegrations(accessContext, workspaceId),
    change: canChangeWorkspaceIntegrations(accessContext, workspaceId),
  };
}

// A direct Connect link returns to its origin. An option opened inside the
// catalog keeps that outer link for after the provider and list, even across OAuth.
export function catalogNavigation(params: URLSearchParams) {
  const returnTo = returnToOf(parseReturnTo(Object.fromEntries(params)));
  const parent = params.get("catalogParent");
  const catalogParent = returnTo && (parent === "provider" || parent === "list") ? parent : null;
  return { returnTo, catalogParent, directReturnTo: catalogParent ? null : returnTo } as const;
}
