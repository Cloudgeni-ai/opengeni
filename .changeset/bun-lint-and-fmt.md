---
---

Lint and format now run on Bun's built-in `bun lint` and `bun fmt`, which read the existing `.oxlintrc.json` and `.oxfmtrc.json`; the oxlint and oxfmt dev dependencies are removed. The one-time reformat of 75 source files is layout only, so no package changes behaviour and none needs a release.
