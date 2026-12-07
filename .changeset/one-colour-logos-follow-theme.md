---
"@opengeni/react": patch
---

A one-colour connector logo (a black or a white mark on a transparent background, like the Opengeni favicon) now takes the theme's ink, so it stays visible in both themes: black turns white in dark themes, white turns dark in light ones.

- Applies to connection logos, logo tiles, the setup card in chat, sign-in prompts and tool icons in the timeline.
- Coloured logos, app icons, solid images and logos the page can't read (images from another origin) are unchanged.
- Hosts can change the treatment with `--og-logo-dark-ink-filter` and `--og-logo-light-ink-filter`; without the theme tokens nothing changes.
