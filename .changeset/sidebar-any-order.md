---
"@opengeni/contracts": minor
---

Sidebar items and the rail's built-in entries share one order. A sidebar layout's `navOrder` option may now hold `item:<id>` keys for top-level sidebar items, placing an app, link, group or list among the entries (for example above Inbox); items it doesn't name follow the entries, as before, so existing layouts look the same. Each key puts that item just after the entry before it; changes keep the layout's item order and `navOrder` in step (`reanchorSidebarNavOrder`, `sortSidebarItemsByNavOrder`), and `navSetup` takes rail entries only. `sidebarNavItemKey`, `sidebarNavItemId` and `SIDEBAR_NAV_ITEM_PREFIX` read and write those keys, and `SIDEBAR_NAV_ORDER_MAX` is now 100. Older clients ignore keys they don't know.
