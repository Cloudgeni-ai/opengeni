---
"@opengeni/react": patch
---

Loading never blinks, and each control has one look:

- `Skeleton` and the built-in loading placeholders (stat tile, setting row, choice cards, usage meter, composer menu) now stay invisible for their first 250 ms and then fade in, so fast loads never flash a skeleton. This changes their timing for embedders. With reduced motion they still wait, then appear without a fade or pulse.
- `ui/content-swap` adds `LoadState`, `DelayedSkeleton` and `useDelayedFlag`. An empty state shows only once a view's data is known, and switching a filter keeps the previous content in place until the new data arrives. Inside `DelayedSkeleton` the placeholders show at once, so the wait applies once.
- The usage-limit editor's Share/Amount/Default switch is now the shared `SegmentedControl`.
- `SegmentedControl` accepts `value={null}` to check no option (the value lives elsewhere, such as a "More" menu). In a row narrower than the control, its options now shrink and truncate their labels instead of overflowing.
- The Meetings list and the GitHub card search fields are now the shared `ToolbarSearch`.
- The session inspector uses underline tabs.
- `ui/tabs` is deprecated in favour of `ui/line-tabs`.
