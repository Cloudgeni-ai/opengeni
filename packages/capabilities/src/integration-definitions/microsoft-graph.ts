import type { IntegrationDefinitionOAuth2Authentication, ReviewedOperation } from "./types";

export const MICROSOFT_GRAPH_OPENAPI_URL =
  "https://raw.githubusercontent.com/microsoftgraph/msgraph-metadata/master/openapi/v1.0/openapi.yaml";

/**
 * The reviewed Graph description the built-ins are compiled from. Update it
 * with scripts/graph-openapi-pin.ts --diff, which prints the
 * operation changes each definition would see.
 */
export const MICROSOFT_GRAPH_OPENAPI_PIN = {
  url: "https://raw.githubusercontent.com/microsoftgraph/msgraph-metadata/ab170ed19a075b7b9df5a95bc4e08d9d49af56bd/openapi/v1.0/openapi.yaml",
  sha256: "eed44b45dd36f8489aabdffedd9de6e2f4e7613c1c7b2d884845e59652d489ff",
} as const;

export const MICROSOFT_GRAPH_BASE_URL = "https://graph.microsoft.com/v1.0";

export const microsoftOAuth = (
  scopes: readonly string[],
): IntegrationDefinitionOAuth2Authentication => ({
  kind: "oauth2",
  provider: "microsoft",
  authorizationUrl: "https://login.microsoftonline.com/common/oauth2/v2.0/authorize",
  tokenUrl: "https://login.microsoftonline.com/common/oauth2/v2.0/token",
  scopes: ["offline_access", "User.Read", ...scopes],
  tokenPlacement: { carrier: "header", name: "Authorization", prefix: "Bearer " },
});

/**
 * Read-only colleague lookup in the work or school directory, shared by the
 * work-account integrations so it is available whichever of them is connected.
 * Microsoft requires User.Read.All for any manager lookup, so only a connection
 * with that permission gets the manager tools.
 */
export const directoryLookupOperations = (
  directoryScope: "User.ReadBasic.All" | "User.Read.All",
): readonly ReviewedOperation[] => {
  const full = directoryScope === "User.Read.All";
  const select = full
    ? "id,displayName,mail,userPrincipalName,jobTitle,department,officeLocation"
    : "id,displayName,mail,userPrincipalName";
  const fields = full
    ? "Profiles include job title, department and office."
    : "This connection reads basic profiles: name, email and sign-in name.";
  const manager: readonly ReviewedOperation[] = full
    ? [
        {
          path: "/users/{user-id}/manager",
          method: "get",
          requiredScopes: ["User.Read.All"],
          description:
            "Read a colleague's manager. user-id is the id from the directory search or the person's sign-in email. A 404 means no manager is set.",
        },
        {
          path: "/me/manager",
          method: "get",
          requiredScopes: ["User.Read.All"],
          description: "Read the signed-in person's manager. A 404 means no manager is set.",
        },
      ]
    : [];
  return [
    {
      path: "/users",
      method: "get",
      odataSkipToken: true,
      requiredScopes: [directoryScope],
      description: `Find colleagues in the organization's directory. Search by name or email with $search="displayName:anna" OR "mail:anna" and send the header ConsistencyLevel: eventual whenever $search is used. Use $select=${select} and $top to keep results small. ${fields}`,
    },
    {
      path: "/users/{user-id}",
      method: "get",
      requiredScopes: [directoryScope],
      description: `Read a colleague's directory profile. user-id is the id from the directory search or the person's sign-in email (userPrincipalName). ${fields}`,
    },
    {
      path: "/users/{user-id}/directReports",
      method: "get",
      odataSkipToken: true,
      requiredScopes: [directoryScope],
      description:
        "List the people who report directly to a colleague. user-id is the id from the directory search or the person's sign-in email.",
    },
    {
      path: "/me/directReports",
      method: "get",
      odataSkipToken: true,
      requiredScopes: [directoryScope],
      description: "List the people who report directly to the signed-in person.",
    },
    ...manager,
  ];
};

export const RECIPIENTS_EXAMPLE = '"toRecipients":[{"emailAddress":{"address":"..."}}]';

export const RESPONSE_BODY = 'Send {"comment":"...","sendResponse":true}.';
