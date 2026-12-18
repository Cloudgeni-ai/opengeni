---
"@opengeni/react": patch
---

`compiled.css` now initializes Tailwind's `--tw-*` runtime variables in the lowest cascade layer (`properties`) instead of outside any layer. Host content rendered inside a component root keeps the values its own layered utilities set, so a `before:content-['·']` separator draws its dot again, and host borders, rings, shadows, transforms and filters there are no longer reset. The package's own components look the same.
