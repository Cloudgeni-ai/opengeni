---
"@opengeni/react": patch
"@opengeni/react-native": patch
---

Show each connection's real logo wherever connections are listed. The "personal connections in this chat" list, tool steps, sign-in requests, an agent's Can use list and event sources now find the logo the same way as the Connectors picker: the connector's own logo, then its service's logo, then its site icon. Gmail, Google Calendar, Google Drive and workspace-added MCP servers no longer show initials.

The mobile app's in-chat connect requests and sign-in rows now show the connector's logo instead of initials: its catalog logo, a bundled service mark (Gmail, Google Calendar, Google Drive, Outlook, Teams and others), or, through the API's image proxy, its upstream logo or site icon. `useNativeImageProxy` keeps the signed-in account's short-lived image proxy ticket current; the ticket is only put into image proxy addresses.
