---
"@opengeni/contracts": minor
"@opengeni/sdk": minor
"@opengeni/db": minor
"@opengeni/core": minor
"@opengeni/runtime": minor
---

An admin can change a custom MCP connector's address in place, from its page, the API (`POST …/capabilities/:capabilityId/address`, `POST …/connectors/:connectorId/address`), the SDK (`changeConnectorAddress`, `changeOrganizationConnectorAddress`) or an app action. The connector keeps its tool names, tool choices, connections and chats. A saved key or shared sign-in is sent to a new host only when the admin chooses that. Each person signs in once more with their own account, which renews the same connection.
