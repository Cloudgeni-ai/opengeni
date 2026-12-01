---
"@opengeni/browserd": patch
---

A click on an element its own container draws a transparent layer over (a shop's variant swatch whose `::after` selection ring covers its image) now lands, as a person's click does, instead of being refused as "only its own container is at its center, where it is clipped or hidden". The container's `::before` or `::after` must be on top with the element showing under it at that point; a layer fixed over the whole window, such as a loading mask, is still refused.
