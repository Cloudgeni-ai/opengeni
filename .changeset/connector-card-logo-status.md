---
"@opengeni/react": patch
"@opengeni/react-native": patch
---

Connection cards in a chat show the service's logo when the catalog has none (for example an MCP server someone added by hand, such as ElevenLabs): the service's own site icon from its registrable domain, loaded through the configured image proxy without a referrer, with the monogram only when that icon is missing. Shared hosting uses the tenant's own host, and private, IP or reserved names never get a remote icon. `capabilityLogoFallback` accepts the row's `endpointUrl`, `providerDomain` and `logoAssetPath` for this.

A finished card says one status, "Connected" (or "Installed" for skills and plugins), with its check on that line instead of beside the header. The "MCP server" label is no longer a pill in the corner: before connecting it shares the quiet line under the name, and a connected card drops it. The note under a sign-in card no longer repeats "You choose what to authorize".
