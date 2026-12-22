import { MICROSOFT_ONEDRIVE_INTEGRATION_DEFINITION } from "./integration-definitions/onedrive";
import { requestPathTemplate } from "./integration-definitions/openapi-filter";
import { MICROSOFT_OUTLOOK_CALENDAR_INTEGRATION_DEFINITION } from "./integration-definitions/outlook-calendar";
import { MICROSOFT_OUTLOOK_CONTACTS_INTEGRATION_DEFINITION } from "./integration-definitions/outlook-contacts";
import { MICROSOFT_OUTLOOK_MAIL_INTEGRATION_DEFINITION } from "./integration-definitions/outlook-mail";
import { MICROSOFT_SHAREPOINT_INTEGRATION_DEFINITION } from "./integration-definitions/sharepoint";
import { MICROSOFT_TEAMS_INTEGRATION_DEFINITION } from "./integration-definitions/teams";
import type {
  IntegrationDefinition,
  IntegrationFacetDefinition,
} from "./integration-definitions/types";

export * from "./integration-definitions/generic-operations";
export * from "./integration-definitions/google-discovery";
export * from "./integration-definitions/google-drive";
export {
  MICROSOFT_GRAPH_OPENAPI_URL,
  MICROSOFT_GRAPH_OPENAPI_PIN,
  MICROSOFT_GRAPH_BASE_URL,
} from "./integration-definitions/microsoft-graph";
export * from "./integration-definitions/onedrive";
export {
  filterOpenApiDocumentForDefinition,
  requestPathTemplate,
} from "./integration-definitions/openapi-filter";
export * from "./integration-definitions/outlook-calendar";
export * from "./integration-definitions/outlook-contacts";
export * from "./integration-definitions/outlook-mail";
export * from "./integration-definitions/sharepoint";
export * from "./integration-definitions/teams";
export type {
  IntegrationDefinitionOAuth2Authentication,
  IntegrationDefinitionSource,
  IntegrationDefinition,
  IntegrationFacetDefinition,
} from "./integration-definitions/types";

/** Rollout never grants provider authority; the normal connection fences still apply. */
export function isIntegrationDefinitionEnabled(
  definitionId: string,
  rollout: {
    teamsEnabled?: boolean;
    teamsAllowedWorkspaceIds?: readonly string[];
    workspaceId?: string;
  } = {},
): boolean {
  return (
    definitionId !== "microsoft-teams" ||
    rollout.teamsEnabled === true ||
    (!!rollout.workspaceId &&
      rollout.teamsAllowedWorkspaceIds?.includes(rollout.workspaceId) === true)
  );
}

export const CORE_INTEGRATION_DEFINITIONS: readonly IntegrationDefinition[] = [
  MICROSOFT_OUTLOOK_MAIL_INTEGRATION_DEFINITION,
  MICROSOFT_OUTLOOK_CALENDAR_INTEGRATION_DEFINITION,
  MICROSOFT_OUTLOOK_CONTACTS_INTEGRATION_DEFINITION,
  MICROSOFT_ONEDRIVE_INTEGRATION_DEFINITION,
  MICROSOFT_SHAREPOINT_INTEGRATION_DEFINITION,
  MICROSOFT_TEAMS_INTEGRATION_DEFINITION,
];

export function integrationDefinitionById(id: string): IntegrationDefinition | undefined {
  return CORE_INTEGRATION_DEFINITIONS.find((definition) => definition.id === id);
}

/**
 * Reviewed `"<method> <path>"` keys that read despite a non-GET method. Only
 * a reviewed definition can supply these; provider documents cannot.
 */
export function integrationDefinitionReadOnlyOperations(
  definition: IntegrationDefinition,
): ReadonlyMap<string, Readonly<{ searchEntityTypes?: readonly string[] }>> {
  if (definition.source.kind !== "openapi" || !definition.source.operationAllowlist) {
    return new Map();
  }
  return new Map(
    definition.source.operationAllowlist
      .filter((entry) => entry.readOnly === true)
      .map((entry) => [
        `${entry.method} ${entry.requestPath ? requestPathTemplate(entry.requestPath) : entry.path}`,
        entry.searchEntityTypes ? { searchEntityTypes: [...entry.searchEntityTypes] } : {},
      ]),
  );
}

export function integrationDefinitionProviderDomain(definition: IntegrationDefinition): string {
  return definition.provider.domain;
}

export function integrationFacetDefinitions(
  definitionId: string | null | undefined,
): readonly IntegrationFacetDefinition[] {
  return definitionId ? (integrationDefinitionById(definitionId)?.facets ?? []) : [];
}
