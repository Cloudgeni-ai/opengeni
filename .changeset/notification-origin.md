---
"@opengeni/contracts": minor
"@opengeni/sdk": minor
"@opengeni/db": minor
"@opengeni/core": minor
"@opengeni/api-router": minor
---

Session notifications record who wrote them. `session.notification.posted` and `session.notification.withdrawn` events and their webhook deliveries carry `origin`: `{ kind: "agent" }` for a notice an agent wrote with its notify tool, or `{ kind: "platform", type, facts }` for one Opengeni wrote about its own workings, with a stable snake_case `type` and the facts its English text is built from, so a product that relays notifications can word or suppress them itself. The origin is set by the code that writes the notification, never inferred from its key; a withdrawal carries the origin of what it withdrew. The platform types are listed in `NOTIFICATION_PLATFORM_ORIGIN_TYPES` (also exported by the SDK with `isKnownNotificationPlatformOriginType`); treat an unknown platform type as not relayable. Migrations 2029-2034 fill the origin of stored notifications from their key, in batches, and of notices written without one; readers tolerate a missing origin.
