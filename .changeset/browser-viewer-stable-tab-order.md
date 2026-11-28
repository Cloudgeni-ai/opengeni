---
"@opengeni/react": patch
---

The browser viewer's tab strip no longer jumps between two orders. A page update used to re-sort the tabs by when the controller first saw them, while each tab-list refresh showed them in the browser's own order, so tabs flipped back and forth. Tabs now keep one order: the person's own Chrome shows its tab-strip order, and a managed browser shows its tabs in the order they opened, instead of Chrome's most-recently-used order, which changed whenever a tab came to the front.
