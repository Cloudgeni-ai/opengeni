---
"@opengeni/browserd": patch
---

A file or folder in the column view of a macOS Open or Save panel (or Finder) can now be selected without opening it. The item holding its name is not listed in a reading and reports nothing selectable, so the name now offers `select` when its nearest listed ancestor is the column's list. The CUA worker is built from a driver revision that selects such an item through the list's selected children only for a click on the item (never as a fallback after a failed press) and reports it done only when reading them back shows the item.
