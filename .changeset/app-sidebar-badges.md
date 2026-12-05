---
"@opengeni/contracts": minor
"@opengeni/db": minor
"@opengeni/sdk": minor
"@opengeni/react": minor
---

Apps can show a badge on their sidebar row. A collection's optional `badge` rule (`app_data_define_collection`, `defineSiteDataCollection` or an app package's `collections`) counts the records that need the person, with the query filter language, and `dot: true` marks changes others made since the person last opened the app. The server keeps the matches on write and counts only records each person can read, so badges stay current while the app is closed; `GET /v1/workspaces/:workspaceId/app-badges` (`listAppBadges` in the SDK) returns them and the workspace live stream sends `workspace.apps.badges.changed` when they may have changed. Each person can mute an app's badge (`badgeMuted` on the sidebar state; Mute badge in the row's menu). Badges use the Inbox count style on web, desktop and the phone app, and never reach the Inbox. All fields are optional; older clients and servers ignore them.
