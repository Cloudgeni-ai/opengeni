---
"@opengeni/browserd": patch
"@opengeni/runtime": patch
---

On macOS, computer use can now pick a file in a standard Open or Save panel without opening it or sending keystrokes. A list's rows that report whether they are selected (table and outline rows, list items, cells and icon-view icons) offer `select`, and so does a file dialog's file or folder name in such a row; it selects the row in the background, as a click would, and the driver confirms the selection. A selected row now shows as `selected`. An element that offers a press is still pressed, and a column-view item, whose list reports no selection to set, is not offered `select`.

Three results now say more when a window is read only in part or cannot be pictured, as large file dialogs often are:

- A click or key press the app did not confirm, on a window whose reading stopped early, says when what could be read of the window is the same as before, as it already did for a whole reading. Before, it read as a plain completed action.
- An element named by role, label or text that is not in a reading that stopped early is refused with a note that the element may be beyond where the reading stopped.
- When no usable picture of a window can be taken, the refusal includes the screen capture's own short reason (for example that its image does not fit the window's size), without file paths.
