# App data declares who it is for

Collections and an app's SQL database now have an audience: app or members
(signed-in workspace members only); one never set reads as app. Data from the
workspace's shared accounts is stored only in members targets: a shared sync's
first run makes a target never set members, a shared sync into a target set to
app is refused, and server code with tools or secrets makes a collection
members at its first write into it (as its mark restricted it before). So the agent needs
a way to set the audience and to understand the refusal. The audience is an
extra limit: who may read data from a connector is unchanged.

What the model sees differently, only where these tools are loaded or listed:

- New tool `app_data_set_audience` (`siteId`, `target`: `sql` or
  `collection:<name>`, `audience`: `app` or `members`, all required): 624
  bytes of description, 668 bytes of schema. It changes only the audience and
  never turns the database on or creates it. A target is always named, so an
  omitted field never picks the whole database.
- `app_data_define_collection` and `app_sql_enable` keep their parameters
  byte for byte. `app_sql_enable`'s description is unchanged too.
  `app_data_define_collection`'s description says a sync's runs limit its
  collection to workspace members instead of "for everyone" (759 to 814
  bytes).
- `app_sync_save`: the `collection` property's description adds that a shared
  sync of a connected tool, or of server code with tools or vault secrets,
  fills only a members target, that its first run makes a target never set
  members, and that one set to app is refused; `mode` says shared
  fills one copy for everyone its target is for instead of "everyone in the
  app". Parameters keep their shape.
- New refusal texts in tool results, only when a write or a setting is
  refused, each naming `app_data_set_audience` where it is the fix: a shared
  sync or server code reaching shared accounts into a target set to app, widening a members target that holds data, and a non-member
  reading members data.
- The bundled sites reference (`site-data.md`, `server-code.md`) says how a
  shared sync's target becomes members and how to set it up front; it reaches
  the model only when read.

Cache: no system prompt text changes.

- A chat whose prompt epoch lists its tools keeps every earlier tool's text,
  bytes and order until its next epoch: the description and annotation changes
  above are frozen because the parameters keep their shape.
- A chat with an explicit first-party selection never gains the new tool: its
  requests stay a strict prefix.
- A listed chat that follows the default tools gets `app_data_set_audience`
  appended after its epoch's tools on its first request after the release
  (once per chat; on wires that send tools before history, that request
  re-caches from the end of the tool list).
- With lazy tool search the tool is not in the request; a load appends it
  after delivered items, and earlier loads replay as loaded.

Covered in `apps/worker/test/prompt-prefix-invariant.test.ts` ("app data
audiences"), with the API's real registrations served through the first-party
server on all seven wires.
