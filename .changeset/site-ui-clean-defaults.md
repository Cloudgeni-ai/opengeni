---
"@opengeni/sdk": minor
"@opengeni/runtime": patch
---

Apps built on the Site UI kit look cleaner by default: one type scale with nothing under 12px (`--og-text-xs` to `--og-text-2xl`), spacing on a 4px grid, a tighter title and card rhythm, equal-height cards in a grid, KPI cards that no longer stretch across the page, 44px touch targets on phones, readable dark-theme red, chart labels no longer crossed by lines, and KPI changes that never split mid-value. The new `@opengeni/sdk/site-ui-qa` module checks a rendered app for these defects (`siteVisualDefects`) and lints styles for off-scale sizes (`lintSiteStyles`); a Chromium gallery test keeps the kit free of them.
