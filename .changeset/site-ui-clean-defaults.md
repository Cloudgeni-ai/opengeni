---
"@opengeni/sdk": minor
"@opengeni/runtime": patch
"@opengeni/api-router": patch
---

Apps built on the Site UI kit look cleaner by default: one type scale with nothing under 12px (`--og-text-xs` to `--og-text-2xl`), spacing on a 4px grid, a tighter title and card rhythm, equal-height cards in a grid, KPI cards that no longer stretch across the page, 44px touch targets on phones, readable dark-theme red, chart labels no longer crossed by lines, and KPI changes that never split mid-value. The new `@opengeni/sdk/site-ui-qa` module checks a rendered app for these defects (`siteVisualDefects`) and lints styles for off-scale sizes (`lintSiteStyles`); a Chromium gallery test keeps the kit free of them.

Dashboards lead with numbers instead of prose: `og.kpis` takes a `trend` and draws a sparkline under the value, money KPIs of 10,000 or more read compact so a row never mixes `$69,303` with `$494.5K`, line charts label each day once under hourly data, tables over 15 rows open at 10 behind Show all (`limit: false` shows every row), and `og-lede` styles a one-line answer. The sites Skill's dashboard guidance asks for three to five KPIs, label headings, one question per chart and no explanatory paragraphs, and `siteDashboardFindings` flags prose in the first screen, sentence headings, crowded line charts and long tables.

Publishing an app (`artifacts_create`, `artifacts_publish`) now warns, without blocking, when an inline script will fail before it runs and leave the page blank: a syntax error, a top-level `const`/`let`/`class` named like a browser global (`const top = …`), or a name declared again by a later script. The scripts are only compiled, never run.
