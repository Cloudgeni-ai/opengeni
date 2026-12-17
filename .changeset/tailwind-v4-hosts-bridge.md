---
"@opengeni/react": patch
---

Docs: hosts that use Tailwind v4 must import the Tailwind bridge (`@opengeni/react/styles.css` with `responsive.css`, `app.css` and an `@source` for the package) into their own Tailwind entry instead of `compiled.css`. `compiled.css` is a separate Tailwind build with the same utility names, so on a host's own markup inside the chat its copy of a utility such as `inline-flex` beats the host's layered `hidden` or `content-[…]`. A browser test now checks that, through the bridge, a host's utilities on its own nodes inside a root keep winning (pseudo-element content, and `display: none` directly and through variants) while the components render as in the package's own build. No runtime change.
