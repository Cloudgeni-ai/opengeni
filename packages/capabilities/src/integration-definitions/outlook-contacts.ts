import { accountIdentityFacet } from "./facets";
import {
  MICROSOFT_GRAPH_BASE_URL,
  MICROSOFT_GRAPH_OPENAPI_PIN,
  MICROSOFT_GRAPH_OPENAPI_URL,
  microsoftOAuth,
} from "./microsoft-graph";
import type { IntegrationDefinition } from "./types";

const CONTACTS_SCOPE = ["Contacts.ReadWrite"] as const;

export const MICROSOFT_OUTLOOK_CONTACTS_INTEGRATION_DEFINITION: IntegrationDefinition = {
  id: "microsoft-outlook-contacts",
  name: "Outlook Contacts",
  summary: "Contacts, contact folders, and people suggestions.",
  protocol: "openapi",
  provider: { id: "microsoft", domain: "graph.microsoft.com" },
  source: {
    kind: "openapi",
    url: MICROSOFT_GRAPH_OPENAPI_URL,
    pinned: MICROSOFT_GRAPH_OPENAPI_PIN,
    schemaMode: "provider_validated_json",
    operationAllowlist: [
      {
        path: "/me/contacts",
        method: "get",
        summary: "List contacts",
        requiredScopes: CONTACTS_SCOPE,
        description:
          "List the signed-in person's contacts. Find one by name with $filter=startswith(displayName,'Ann') or by email with $filter=emailAddresses/any(a:a/address eq 'ann@contoso.com'); pick fields with $select and page with $top and $skip.",
      },
      {
        path: "/me/contacts/{contact-id}",
        method: "get",
        summary: "Get contact",
        requiredScopes: CONTACTS_SCOPE,
        description: "Read one contact by its id.",
      },
      {
        path: "/me/contacts",
        method: "post",
        summary: "Create contact",
        requiredScopes: CONTACTS_SCOPE,
        description:
          'Create a contact. Send {"givenName":"...","surname":"...","emailAddresses":[{"address":"...","name":"..."}],"businessPhones":["..."]}.',
      },
      {
        path: "/me/contacts/{contact-id}",
        method: "patch",
        summary: "Update contact",
        requiredScopes: CONTACTS_SCOPE,
        description:
          "Update a contact; send only the fields to change. A list such as emailAddresses is replaced as a whole.",
      },
      {
        path: "/me/contacts/{contact-id}",
        method: "delete",
        summary: "Delete contact",
        requiredScopes: CONTACTS_SCOPE,
        description: "Delete one contact by its id.",
      },
      {
        path: "/me/contactFolders",
        method: "get",
        summary: "List contact folders",
        requiredScopes: CONTACTS_SCOPE,
        description: "List the signed-in person's contact folders with their ids.",
      },
      {
        path: "/me/contactFolders/{contactFolder-id}",
        method: "get",
        summary: "Get contact folder",
        requiredScopes: CONTACTS_SCOPE,
        description: "Read one contact folder by its id.",
      },
      {
        path: "/me/contactFolders",
        method: "post",
        summary: "Create contact folder",
        requiredScopes: CONTACTS_SCOPE,
        description: 'Create a contact folder. Send {"displayName":"..."}.',
      },
      {
        path: "/me/contactFolders/{contactFolder-id}/childFolders",
        method: "get",
        summary: "List child contact folders",
        requiredScopes: CONTACTS_SCOPE,
        description: "List the folders inside a contact folder.",
      },
      {
        path: "/me/contactFolders/{contactFolder-id}/contacts",
        method: "get",
        summary: "List contacts in a folder",
        requiredScopes: CONTACTS_SCOPE,
        description:
          "List the contacts in one contact folder. Filter with $filter and page with $top and $skip.",
      },
      {
        path: "/me/contactFolders/{contactFolder-id}/contacts",
        method: "post",
        summary: "Create contact in a folder",
        requiredScopes: CONTACTS_SCOPE,
        description: "Create a contact in one contact folder.",
      },
      {
        path: "/me/contactFolders/{contactFolder-id}/contacts/{contact-id}",
        method: "get",
        summary: "Get contact in a folder",
        requiredScopes: CONTACTS_SCOPE,
        description: "Read one contact in a contact folder.",
      },
      {
        path: "/me/people",
        method: "get",
        summary: "Find relevant people",
        requiredScopes: ["People.Read"],
        description:
          'Find the people the signed-in person works or communicates with most, including colleagues who aren\'t saved contacts. Search by name with $search="ann". Returns names and email addresses.',
      },
    ],
    genericPathScope: { prefixes: ["/me/contacts", "/me/contactFolders", "/me/people"] },
  },
  baseUrl: MICROSOFT_GRAPH_BASE_URL,
  authentication: microsoftOAuth(["Contacts.ReadWrite", "People.Read"]),
  facets: [accountIdentityFacet("microsoft")],
};
