import type {
  InteractionCredentialAuthorityRef,
  NetworkRouteConfiguration as NetworkRouteConfigurationValue,
  SiteAuthAuthority as SiteAuthAuthorityValue,
} from "@opengeni/contracts";
import { and, eq, inArray } from "drizzle-orm";
import * as schema from "../schema";
import type { Database } from "../database";
import { InteractionResourceNotFoundError, InteractionResourceStateError } from "./operations";

export function credentialRefsFromRoute(
  configuration: NetworkRouteConfigurationValue,
): InteractionCredentialAuthorityRef[] {
  return "credential" in configuration && configuration.credential
    ? [configuration.credential]
    : [];
}

export function credentialRefsFromAuthorities(
  authorities: readonly SiteAuthAuthorityValue[],
): InteractionCredentialAuthorityRef[] {
  return authorities.flatMap((authority) =>
    "credential" in authority && authority.credential ? [authority.credential] : [],
  );
}

function credentialRefKey(reference: InteractionCredentialAuthorityRef): string {
  return `${reference.connectionId}\u0000${reference.connectionSubjectId ?? ""}\u0000${reference.providerDomain}`;
}

export function introducedCredentialRefs(
  current: readonly InteractionCredentialAuthorityRef[],
  candidate: readonly InteractionCredentialAuthorityRef[],
): InteractionCredentialAuthorityRef[] {
  const trusted = new Set(current.map(credentialRefKey));
  return candidate.filter((reference) => !trusted.has(credentialRefKey(reference)));
}

export async function assertCredentialAuthorities(
  db: Database,
  workspaceId: string,
  refs: readonly InteractionCredentialAuthorityRef[],
): Promise<void> {
  if (refs.length === 0) return;
  const ids = [...new Set(refs.map((reference) => reference.connectionId))];
  const rows = await db
    .select({
      id: schema.connections.id,
      subjectId: schema.connections.subjectId,
      providerDomain: schema.connections.providerDomain,
      status: schema.connections.status,
    })
    .from(schema.connections)
    .where(
      and(eq(schema.connections.workspaceId, workspaceId), inArray(schema.connections.id, ids)),
    );
  const byId = new Map(rows.map((row) => [row.id, row]));
  for (const reference of refs) {
    const row = byId.get(reference.connectionId);
    if (
      !row ||
      row.subjectId !== reference.connectionSubjectId ||
      row.providerDomain !== reference.providerDomain
    ) {
      throw new InteractionResourceNotFoundError("Credential authority not found");
    }
    if (row.status !== "active") {
      throw new InteractionResourceStateError("Credential authority is not active");
    }
  }
}
