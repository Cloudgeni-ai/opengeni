---
"@opengeni/browserd": minor
"@opengeni/contracts": minor
"@opengeni/interaction": minor
"@opengeni/runtime": patch
"@opengeni/sdk": minor
---

Desktop control runs on CUA Driver 0.81.1 on macOS, Linux and Windows. The worker is built from upstream `cua-driver-rs-v0.81.1` merged with the fork's own changes, the SDK is `@trycua/cua-driver` 0.81.1, and the three platform tool catalogs are regenerated from that worker. A Linux host missing `libXtst.so.6`, which the 0.81 SDK now needs, is told to install `libxtst6`.

A file or folder in the column view of a macOS Open or Save panel (or Finder) can now be selected without opening it: its name offers `select` when its nearest listed ancestor is the column's list, and the driver selects it through that list only for a click on the item, reporting it done only when the list's selected children show it. After a press that failed, only the pressed item itself can be selected, never the row around a button, and when the nearest list refuses an item nothing further up is selected instead. macOS window listings keep floating panels (inspectors, palettes) beside normal windows and modal panels, and a press whose window closes counts as done only when the press reached the app.

The screen-sharing indicator macOS attaches to a captured app's window is no longer a computer target or the front window; native `list_windows` calls still return it.

CUA can confirm a written value by the field reading it back while reporting that the app did not take it (`committed: "not_committed"`) or that nothing else shows it did (`"unproven"`, as for every value written into web content). A `set_value` CUA reports so now ends with its outcome unknown and an error saying the app did not keep the value, or that nothing shows it did, with the reading taken after it (of the window it opened, if any), so its receipt keeps that for good: a retried or replayed batch, a lost reply or a restarted controller never reads such a write as done and runs on to submit it. A batch run as one operation sends each action that sets a value before the next action, pausing without reading the window (so later steps keep their tokens), and stops at the first such write: that action's outcome is unknown, the actions before it completed and none after it ran, whether a press, another fill or nothing follows. When it is the batch's last action, the reading after the batch is checked first, so a field that does not show the value says so. Typed text CUA reports so still completes, since many fields take typed text only when the edit ends with Tab or Return: the computer action receipt has an optional `valueCommit` for it (returned to callers that pass `receiptValueCommit=1`), and the model is told to check what the app shows before typing it again.
