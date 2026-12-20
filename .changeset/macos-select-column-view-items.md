---
"@opengeni/browserd": patch
---

A file or folder in the column view of a macOS Open or Save panel (or Finder) can now be selected without opening it. The item holding its name is not listed in a reading and reports nothing selectable, so the name now offers `select` when its nearest listed ancestor is the column's list. The CUA worker is built from a driver revision that selects such an item through its own column's list only for a click on the item, and reports it done only when reading the list's selected children back shows the item. The same revision stops two false successes: after a press that failed, only the pressed item itself (a row, cell, list item or icon) can be selected, never the row around a button; and when the nearest list refuses an item, nothing further up is selected instead.
