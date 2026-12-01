---
"@opengeni/browserd": patch
---

A browser fill replaces the field text in one edit, as typing over a selection does, so a field that refills itself when empty (a quantity that falls back to 1) ends up with the requested value instead of the old digit in front of it. An empty fill still clears the field.
