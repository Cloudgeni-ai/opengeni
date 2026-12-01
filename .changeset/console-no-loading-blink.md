---
"@opengeni/react": patch
---

Loading never blinks, and each control has one look:

- `Skeleton` and the built-in loading placeholders stay invisible for their first 250 ms and then fade in, so fast loads never flash a skeleton.
- `ui/content-swap` adds `LoadState`, `DelayedSkeleton` and `useDelayedFlag`. An empty state shows only once a view's data is known, and switching a filter keeps the previous content in place until the new data arrives.
- The usage-limit editor's Share/Amount/Default switch is now the shared `SegmentedControl`.
- The Meetings list and the GitHub card search fields are now the shared `ToolbarSearch`.
- The session inspector uses underline tabs.
- `segmentedTrackClassName` and `segmentedOptionClassName` give a tab list the segmented look.
- `ui/tabs` is deprecated in favour of `ui/line-tabs`.
