---
"@opengeni/contracts": minor
"@opengeni/react": minor
"@opengeni/core": patch
"@opengeni/runtime": patch
"@opengeni/api-router": patch
"@opengeni/db": patch
---

Event triggers read as what happened instead of raw event types: "Meeting transcript ready" for `recording.transcript.ready`, "Pull request opened", "Email received", "Device key expired". The automation event picker, its picked events, automation rows and summaries, a chat's "waiting on" words, template and agent trigger hints, and an event source's event and delivery logs all use the names, and the picker finds events by their names, so searching "meeting" finds the transcript. The raw type stays on hover and in an event's details, and the picker shows it beside each name where a source has no names (MCP, hand-written webhooks). A chat's wait quotes the names ("Waiting for “Check finished” from GitHub"), acronyms keep their case mid-sentence, `recording.*` reads "Every meeting event", and This workspace's event summaries open with the same names ("Meeting transcript ready: Weekly sync"). Names come per source, so a hand-written webhook's `push` doesn't read as GitHub's; types no source names read as their words ("deployment_status.created" is "Deployment status created").

`@opengeni/contracts/event-triggers` exports `EVENT_TYPE_NAMES`, `eventTypeName`, `eventTypePrefixName`, `eventTypeFamily` and `humanizeEventType`. `eventTypeLabel`, `eventTypesLabel` and `deliveryTitle` take an optional source, and `InboundEventRow` and `EventDeliveryRow` an optional `source` prop, whose kind picks the names. `eventTypesLabel` takes `{ quoted }`. `automationEventsPatch` gives the change a new event list makes, and `AutomationForm` takes `startsBlank`: in a blank new automation, picking the first event replaces the default schedule nobody touched, so "when a transcript is ready" doesn't also run every weekday, and removing it brings the schedule back; saved, duplicated and template automations keep theirs. An automation with events that keeps failing says when it runs again: at its next event, or its next scheduled time or event.

This workspace's event source is described as chats, meetings, apps and usage, its meeting events say "meeting", and the picker offers a typed type for This workspace or Gmail, which send only what they list, only as a wildcard that covers a listed type. The event-triggers skill now says it covers events in this workspace (meetings, chats).

An event source no longer shows "active" while every automation on it is blocked by a source-wide problem (needs reconnecting, not answering, permission missing): the source and the list show it blocked with the reason. A blocked source is checked less often the longer it stays blocked (at least 15 minutes, at most 6 hours apart) instead of every 15 minutes forever, and saving the automation still checks again at once.

`event_sources_list` and `event_source_get` give an agent each shared payload field description once instead of repeating it on every event type, so This workspace's event types go from 18,594 to 9,411 characters with nothing lost.
