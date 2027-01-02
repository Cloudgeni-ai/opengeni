# A person's Slack direct messages as an event source

A person's own Slack direct messages with other people can start their
automations ("Slack (your DMs)"). Two texts that list the sources needing no
setup now name them, so an agent asked to react to a direct message finds the
source instead of looking for one a person has to add:

- the description of `event_sources_list`: "their Gmail, **their Slack direct
  messages,** This workspace for meetings …"
- step 1 of the `event-triggers` Skill: "their Gmail, **their Slack direct
  messages with other people,** and This workspace …"

The source's own event types, fields and blocked reasons come only in the
result of reading that source. An event's summary, which the started chat also
gets, reads "DM from Maya: …", "DM to Maya: …" or "Group DM from Maya: …". No
system prompt changes.

Not tried with a model.

| Text | Bytes before | Bytes after | GPT tokens (o200k_base) |
| --- | --- | --- | --- |
| `event_sources_list` description | 747 | 776 | 151 to 156 |
| `event-triggers` Skill | 8,406 | 8,453 | 2,188 to 2,196 |

Cache: nothing an earlier request sent changes. A tool list that holds
`event_sources_list` is written to the cache once more after the release.
