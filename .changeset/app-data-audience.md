---
"@opengeni/contracts": minor
"@opengeni/db": minor
"@opengeni/api-router": minor
---

App collections and an app's SQL database now declare an `audience`: `app` (the default, everyone the app reaches) or `members` (only signed-in, live members of the app's workspace). Data from the workspace's shared accounts, written by a shared app sync or by server code with tools or secrets, can be written only into `members` targets, checked in the write's own transaction (`audience_too_broad`). A `members` target widens to `app` only while it holds no data (`audience_locked`). This replaces the after-the-fact marks in `site_tool_data_sources`; migration 1896 sets `members` on every target the previous release had marked or a live shared sync fills. See "Data from shared accounts" in docs/app-server-code.md.

- `SiteDataCollectionDefinitionRequest`, `app_data_define_collection` and app packages take `audience`; `SiteSqlSettingsRequest` and `app_sql_enable` take `audience`, with `enabled` now optional. Collection and Site SQL describe responses report it.
- App server code runs on the app's own principal `server:<appId>`, owned by the workspace. Each version's code (by digest) is granted to it once, by the person who made the version current under the same checks a publish makes (`app_server_grants`); a granted version keeps running when that person leaves. The tool gateway sees the principal as a workspace service, so it reaches only accounts shared with the whole workspace.
- Reading a `members` target needs a live member; the earlier per-connector reader rule and its 30-second inventory cache are gone. Run output of code with tools or secrets is held the same way.
- The publication readiness warning `site_data_members_only` replaces `tool_data_members_only`.
- Rolling deploy: run migration 1896, then roll the API. Older and newer API pods coexist: a trigger turns marks older pods write into `members`, and newer pods record marks for their shared-account writes so older pods restrict them. No secret or configuration changes.
