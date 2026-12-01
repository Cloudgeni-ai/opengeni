---
"@opengeni/contracts": minor
"@opengeni/react": minor
"@opengeni/core": patch
"@opengeni/runtime": patch
---

Event triggers read as what happened instead of raw event types: "Meeting transcript ready" for `recording.transcript.ready`, "Pull request opened", "Email received", "Device key expired". The automation event picker, its picked events, automation rows and summaries, a chat's "waiting on" words, template and agent trigger hints, and an event source's event and delivery logs all use the names, and the picker finds events by their names, so searching "meeting" finds the transcript. The raw type stays on hover and in an event's details. Names come per source, so a hand-written webhook's `push` doesn't read as GitHub's; types no source names read as their words ("deployment_status.created" is "Deployment status created").

`@opengeni/contracts/event-triggers` exports `EVENT_TYPE_NAMES`, `eventTypeName`, `eventTypeFamily` and `humanizeEventType`. `eventTypeLabel`, `eventTypesLabel` and `deliveryTitle` take an optional source, and `InboundEventRow` and `EventDeliveryRow` an optional `source` prop, whose kind picks the names. `automationEventsPatch` gives the change a new event list makes: a new automation's first event replaces the default schedule nobody touched, so "when a transcript is ready" doesn't also run every weekday.

This workspace's event source is described as chats, meetings, apps and usage, its meeting events say "meeting", and the picker no longer offers an unlisted type for This workspace or Gmail, which send only what they list. The event-triggers skill now says it covers events in this workspace, such as a meeting's transcript being ready.
