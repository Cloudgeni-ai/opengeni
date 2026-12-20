---
"@opengeni/browserd": patch
---

On macOS, computer use can now pick a file in a standard Open or Save panel without opening it or sending keystrokes. A list's rows that report whether they are selected (table and outline rows, list items, cells and icon-view icons) offer `select`, and so does a file dialog's file or folder name in such a row; it selects the row in the background, as a click would, and the driver confirms the selection. A selected row now shows as `selected`. An element that offers a press is still pressed, and a column-view item, whose list reports no selection to set, is not offered `select`.
