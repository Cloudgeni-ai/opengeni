import { accountIdentityFacet } from "./facets";
import {
  MICROSOFT_GRAPH_BASE_URL,
  MICROSOFT_GRAPH_OPENAPI_PIN,
  MICROSOFT_GRAPH_OPENAPI_URL,
  directoryLookupOperations,
  microsoftOAuth,
} from "./microsoft-graph";
import type { IntegrationDefinition } from "./types";

/** Delegated work/school account access. Message sends use the connected human. */
export const MICROSOFT_TEAMS_INTEGRATION_DEFINITION: IntegrationDefinition = {
  id: "microsoft-teams",
  name: "Microsoft Teams",
  summary:
    "Read and search teams, channels and chats, look up colleagues, and send messages as your connected Microsoft account.",
  protocol: "openapi",
  provider: { id: "microsoft", domain: "graph.microsoft.com" },
  source: {
    kind: "openapi",
    url: MICROSOFT_GRAPH_OPENAPI_URL,
    pinned: MICROSOFT_GRAPH_OPENAPI_PIN,
    schemaMode: "provider_validated_json",
    // No tenant-wide export, membership/admin changes, app installation, or beta APIs.
    operationAllowlist: [
      {
        path: "/search/query",
        method: "post",
        readOnly: true,
        searchEntityTypes: ["chatMessage"],
        requiredScopes: ["Chat.Read", "ChannelMessage.Read.All"],
        description:
          'Search Teams chat and channel messages the signed-in person can access, using the same index as the Teams search box. Send {"requests":[{"entityTypes":["chatMessage"],"query":{"queryString":"..."},"from":0,"size":25}]}, with exactly one entry in requests per call. KQL is supported in queryString, for example pricing from:"Anna Larsen". Page with from and size; for messages, total counts only the current page, so use moreResultsAvailable to decide whether to fetch more. Sorting is not supported. Hits include a summary and the message\'s chat or channel ids; read the full message or thread with the chat and channel message tools. Only chatMessage can be searched here.',
      },
      {
        path: "/me/joinedTeams",
        method: "get",
        odataSkipToken: true,
        requiredScopes: ["Team.ReadBasic.All"],
      },
      { path: "/teams/{team-id}", method: "get", requiredScopes: ["Team.ReadBasic.All"] },
      {
        path: "/teams/{team-id}/channels",
        method: "get",
        odataSkipToken: true,
        requiredScopes: ["Channel.ReadBasic.All"],
      },
      {
        path: "/teams/{team-id}/channels/{channel-id}",
        method: "get",
        requiredScopes: ["Channel.ReadBasic.All"],
      },
      {
        path: "/teams/{team-id}/channels/{channel-id}/messages",
        method: "get",
        odataSkipToken: true,
        requiredScopes: ["ChannelMessage.Read.All"],
        // Graph declares these here but supports only $top and $expand; it
        // answers $orderby with "Query option 'OrderBy' is not allowed".
        omitQueryParameters: ["$orderby", "$skip", "$search", "$filter", "$count"],
      },
      {
        path: "/teams/{team-id}/channels/{channel-id}/messages",
        method: "post",
        requiredScopes: ["ChannelMessage.Send"],
      },
      {
        path: "/teams/{team-id}/channels/{channel-id}/messages/{chatMessage-id}",
        method: "get",
        requiredScopes: ["ChannelMessage.Read.All"],
      },
      {
        path: "/teams/{team-id}/channels/{channel-id}/messages/{chatMessage-id}/replies",
        method: "get",
        odataSkipToken: true,
        requiredScopes: ["ChannelMessage.Read.All"],
      },
      {
        path: "/teams/{team-id}/channels/{channel-id}/messages/{chatMessage-id}/replies",
        method: "post",
        requiredScopes: ["ChannelMessage.Send"],
      },
      {
        path: "/teams/{team-id}/channels/{channel-id}/messages/{chatMessage-id}/replies/{chatMessage-id1}",
        method: "get",
        requiredScopes: ["ChannelMessage.Read.All"],
      },
      { path: "/chats", method: "get", odataSkipToken: true, requiredScopes: ["Chat.Read"] },
      { path: "/chats/{chat-id}", method: "get", requiredScopes: ["Chat.Read"] },
      {
        path: "/chats/{chat-id}/messages",
        method: "get",
        odataSkipToken: true,
        requiredScopes: ["Chat.Read"],
      },
      { path: "/chats/{chat-id}/messages", method: "post", requiredScopes: ["ChatMessage.Send"] },
      {
        path: "/chats/{chat-id}/messages/{chatMessage-id}",
        method: "get",
        requiredScopes: ["Chat.Read"],
      },
      ...directoryLookupOperations("User.Read.All"),
    ],
  },
  baseUrl: MICROSOFT_GRAPH_BASE_URL,
  authentication: {
    ...microsoftOAuth([
      "Team.ReadBasic.All",
      "Channel.ReadBasic.All",
      "ChannelMessage.Read.All",
      "ChannelMessage.Send",
      "Chat.Read",
      "ChatMessage.Send",
      "User.Read.All",
    ]),
    authorizationUrl: "https://login.microsoftonline.com/organizations/oauth2/v2.0/authorize",
    tokenUrl: "https://login.microsoftonline.com/organizations/oauth2/v2.0/token",
  },
  facets: [accountIdentityFacet("microsoft")],
};
