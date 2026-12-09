---
"@opengeni/contracts": minor
"@opengeni/react": minor
"@opengeni/core": patch
"@opengeni/runtime": patch
"@opengeni/api-router": patch
---

Azure Monitor alerts can start automations without a hand-written webhook format. `WEBHOOK_FORMAT_PRESETS` has `azure-monitor`, which reads the Azure Monitor common alert schema that metric, log search and activity log alerts share. An action group's webhook can't sign, so the preset uses the `url_token` scheme: the person adds a secret of their own to the URL they give the action group and pastes the same secret into the source. The event type is the alert's monitor condition, `Fired` or `Resolved`; an alert in one state runs automations once however often Azure sends it, and its resolution is a separate event. The whole alert is the event's data, so conditions match fields such as `data.data.essentials.severity`, and the source's event-type catalog lists both types with those fields.

"Add a source" and an agent's Add trigger offer Azure Monitor by name, and agents add it with `event_sources_create_webhook` and `preset: "azure-monitor"`. `@opengeni/react/automations` adds the `azure-monitor` event source choice and `eventSourceChoiceSecretIsOwn(choice)`, and `PastedWebhookSetup` gains an optional `ownSecret` for an app that shows no secret to paste back, so the console no longer says such an app "shows" one. `EventTypeFamily` and `EVENT_TYPE_NAMES` gain `azure-monitor` ("Alert fired", "Alert resolved"). A source waiting for its URL secret names the app in its reason. No migration: the preset's name fits what a stored format's `preset` already allows, so servers and workers from before it read these sources unchanged.
