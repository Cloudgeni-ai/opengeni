---
"@opengeni/contracts": minor
---

Sidebar items and the rail's built-in entries share one order. A sidebar layout's `navOrder` option may now hold `item:<id>` keys for top-level sidebar items, placing an app, link, group or list among the entries (for example above Inbox); items it doesn't name follow the entries, as before, so existing layouts look the same. `sidebarNavItemKey`, `sidebarNavItemId` and `SIDEBAR_NAV_ITEM_PREFIX` read and write those keys, and `SIDEBAR_NAV_ORDER_MAX` is now 100. Older clients ignore keys they don't know.
