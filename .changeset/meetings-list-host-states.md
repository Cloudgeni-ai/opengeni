---
"@opengeni/react": minor
"@opengeni/react-native": minor
---

The meetings lists take the host's own empty and error states. `MeetingsList` (React Native) and `MeetingsListPage` (web) accept `renderEmpty` and `renderError`: `renderEmpty` gets whether recording is off here (and, on the web, the search), and `renderError` gets the error and a `retry` that loads the list again (on React Native it also calls `onRefresh`, as a pull does). Without them each list shows exactly what it showed before. New types: `MeetingsListEmptyState` and `MeetingsListErrorState` from `@opengeni/react-native/meetings`, and `MeetingsListPageEmptyState` and `MeetingsListPageErrorState` from `@opengeni/react/meetings`.
