---
"@opengeni/react": patch
---

Add `LoadState`, `DelayedSkeleton` and `useDelayedFlag` to `ui/content-swap`: an empty state shows only once a view's data is known, switching a filter keeps the previous content in place until the new data arrives, and a skeleton appears only when a first load takes longer than 250 ms.
