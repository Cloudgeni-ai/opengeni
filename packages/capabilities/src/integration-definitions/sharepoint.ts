import { accountIdentityFacet } from "./facets";
import {
  MICROSOFT_GRAPH_BASE_URL,
  MICROSOFT_GRAPH_OPENAPI_PIN,
  MICROSOFT_GRAPH_OPENAPI_URL,
  directoryLookupOperations,
  microsoftOAuth,
} from "./microsoft-graph";
import type { IntegrationDefinition } from "./types";

const SHAREPOINT_SCOPE = ["Sites.ReadWrite.All"] as const;

/** Mail, calendar and chat entities stay behind their own reviewed tools. */
const SHAREPOINT_SEARCH_ENTITY_TYPES = ["driveItem", "listItem", "list", "site", "drive"] as const;

/**
 * Delegated work/school SharePoint access. OneDrive stays on personal-account
 * compatible file scopes, so site discovery, lists and search live here.
 */
export const MICROSOFT_SHAREPOINT_INTEGRATION_DEFINITION: IntegrationDefinition = {
  id: "microsoft-sharepoint",
  name: "SharePoint",
  summary: "Find SharePoint sites, browse document libraries and lists, and search content.",
  protocol: "openapi",
  provider: { id: "microsoft", domain: "graph.microsoft.com" },
  source: {
    kind: "openapi",
    url: MICROSOFT_GRAPH_OPENAPI_URL,
    pinned: MICROSOFT_GRAPH_OPENAPI_PIN,
    schemaMode: "provider_validated_json",
    // No site, list or page administration, permission changes or tenant-wide enumeration.
    operationAllowlist: [
      {
        path: "/search/query",
        method: "post",
        readOnly: true,
        searchEntityTypes: SHAREPOINT_SEARCH_ENTITY_TYPES,
        requiredScopes: SHAREPOINT_SCOPE,
        description:
          'Search SharePoint and OneDrive files, lists, list items and sites the signed-in person can access. Send {"requests":[{"entityTypes":["driveItem","listItem","list","site"],"query":{"queryString":"..."},"from":0,"size":25}]}. Use entityTypes driveItem for files, listItem for list items, list for lists and libraries, site for sites and drive for document libraries; one request may combine any of them, which finds content whatever its kind. List rows are listItem results, not driveItem. KQL is supported in queryString (for example filetype:docx or path:"https://contoso.sharepoint.com/sites/hr"). Page with from and size. Only driveItem, listItem, list, site and drive can be searched here.',
      },
      {
        path: "/sites",
        method: "get",
        odataSkipToken: true,
        requiredScopes: SHAREPOINT_SCOPE,
        description:
          "Find SharePoint sites by keyword with $search (for example $search=marketing). Returns sites the signed-in person can access.",
      },
      {
        path: "/me/followedSites",
        method: "get",
        odataSkipToken: true,
        requiredScopes: SHAREPOINT_SCOPE,
      },
      { path: "/sites/{site-id}", method: "get", requiredScopes: SHAREPOINT_SCOPE },
      {
        path: "/sites/{site-id}/getByPath(path='{path}')",
        method: "get",
        requiredScopes: SHAREPOINT_SCOPE,
        // Graph rejects a server-relative path inside the function call's
        // quotes; its colon form addresses the same site.
        requestPath: "/sites/{site-id}:/{+path}",
        description:
          "Resolve a SharePoint site URL. For https://contoso.sharepoint.com/sites/hr, use site-id contoso.sharepoint.com and path /sites/hr. If that fails, find the site by keyword with the site search instead.",
      },
      {
        path: "/sites/{site-id}/sites",
        method: "get",
        odataSkipToken: true,
        requiredScopes: SHAREPOINT_SCOPE,
      },
      { path: "/sites/{site-id}/drive", method: "get", requiredScopes: SHAREPOINT_SCOPE },
      {
        path: "/sites/{site-id}/drives",
        method: "get",
        odataSkipToken: true,
        requiredScopes: SHAREPOINT_SCOPE,
      },
      {
        path: "/sites/{site-id}/lists",
        method: "get",
        odataSkipToken: true,
        requiredScopes: SHAREPOINT_SCOPE,
        description:
          "List a site's lists and document libraries with their ids and names. Read a list's rows with the list items tool.",
      },
      { path: "/sites/{site-id}/lists/{list-id}", method: "get", requiredScopes: SHAREPOINT_SCOPE },
      {
        path: "/sites/{site-id}/lists/{list-id}/items",
        method: "get",
        odataSkipToken: true,
        requiredScopes: SHAREPOINT_SCOPE,
        description:
          "List items in a SharePoint list. Use $expand=fields to include column values, and $filter on fields/<column> only for indexed columns.",
      },
      {
        path: "/sites/{site-id}/lists/{list-id}/items",
        method: "post",
        requiredScopes: SHAREPOINT_SCOPE,
        description:
          'Create an item in a SharePoint list. Send {"fields":{"Title":"...","<Column>":"..."}} using the list\'s internal column names.',
      },
      {
        path: "/sites/{site-id}/lists/{list-id}/items/{listItem-id}",
        method: "get",
        requiredScopes: SHAREPOINT_SCOPE,
      },
      {
        path: "/sites/{site-id}/lists/{list-id}/items/{listItem-id}/fields",
        method: "patch",
        requiredScopes: SHAREPOINT_SCOPE,
        description:
          "Update column values of a SharePoint list item. Send only the changed columns by internal name.",
      },
      {
        path: "/sites/{site-id}/pages",
        method: "get",
        odataSkipToken: true,
        requiredScopes: SHAREPOINT_SCOPE,
      },
      { path: "/drives/{drive-id}/root", method: "get", requiredScopes: SHAREPOINT_SCOPE },
      {
        path: "/drives/{drive-id}/items/{driveItem-id}",
        method: "get",
        requiredScopes: SHAREPOINT_SCOPE,
        description:
          "Read a file or folder in a document library: its name, size, dates and web link. Read a file's content with the download file tool.",
      },
      {
        path: "/drives/{drive-id}/items/{driveItem-id}/content",
        method: "get",
        summary: "Download file",
        requiredScopes: SHAREPOINT_SCOPE,
        description: "Download a document library file's content by its drive id and item id.",
      },
      {
        path: "/drives/{drive-id}/items/{driveItem-id}/children",
        method: "get",
        odataSkipToken: true,
        requiredScopes: SHAREPOINT_SCOPE,
        description:
          "List files and folders in a document library folder. Use driveItem-id root for the library's top level.",
      },
      {
        path: "/drives/{drive-id}/search(q='{q}')",
        method: "get",
        requiredScopes: SHAREPOINT_SCOPE,
      },
      ...directoryLookupOperations("User.ReadBasic.All"),
    ],
  },
  baseUrl: MICROSOFT_GRAPH_BASE_URL,
  authentication: {
    ...microsoftOAuth([...SHAREPOINT_SCOPE, "User.ReadBasic.All"]),
    authorizationUrl: "https://login.microsoftonline.com/organizations/oauth2/v2.0/authorize",
    tokenUrl: "https://login.microsoftonline.com/organizations/oauth2/v2.0/token",
  },
  facets: [accountIdentityFacet("microsoft")],
};
