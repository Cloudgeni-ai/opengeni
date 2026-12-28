import type { AuthNeededItem } from "./timeline/types";
import type { CapabilityCatalogItem } from "@opengeni/sdk";
import { type OpenGeniText } from "./messages/runtime";
import { capabilityReconnectConnectionId } from "./auth-needed-presentation";

/** Recovery events identify runtime servers/connections, while recommendation
 * events already carry a catalog id. Never guess among same-domain accounts. */
export function sessionAuthRecommendation(
  t: OpenGeniText,
  item: AuthNeededItem,
  catalog: CapabilityCatalogItem[],
): AuthNeededItem | undefined {
  if (
    item.authoritySource === "host" ||
    item.reason === "unsupported_auth" ||
    item.reason === "resource_scope_unavailable" ||
    item.reason === "account_scope_fixed"
  )
    return undefined;
  if (item.capability) return item;
  // A connected account that needs more access keeps the notice's own
  // "Allow access" step-up for that exact account; a connect card would read
  // as already connected and offer nothing.
  if (item.reason === "insufficient_scope" && item.connectionId) return undefined;
  const recoveryServerId = item.canonicalServerId ?? item.serverId;
  const matches = catalog.filter(
    (candidate) =>
      (recoveryServerId !== null &&
        candidate.runtime.mcpServerId === recoveryServerId &&
        recoveryServerId !== "opengeni") ||
      (item.connectionId !== null && candidate.connectionRef?.connectionId === item.connectionId),
  );
  if (matches.length !== 1) return undefined;
  const entry = matches[0]!;
  const personalAccess = item.reason === "personal_authority_unavailable";
  if (
    personalAccess &&
    ((item.connectionSubjectScope ?? entry.connectionRef?.subjectScope) !== "subject" ||
      entry.connectionRef?.authoritySource === "host")
  )
    return undefined;
  const capability: NonNullable<AuthNeededItem["capability"]> = {
    id: entry.id,
    name: entry.name,
    kind: entry.kind,
    source: entry.source,
    action: "connect",
    rationale: personalAccess
      ? t("sessionAuthRecommendation.reviewPermissionToUseYour")
      : t("sessionAuthRecommendation.reconnectThisIntegrationToUse"),
    requiredVariables: [],
  };
  const lapsed = { ...item, capability };
  // One exact account whose saved sign-in stopped working: say that.
  return capabilityReconnectConnectionId(lapsed)
    ? {
        ...item,
        capability: {
          ...capability,
          rationale: t("sessionAuthRecommendation.signInStoppedWorking"),
        },
      }
    : lapsed;
}
