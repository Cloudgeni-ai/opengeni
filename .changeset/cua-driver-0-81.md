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

CUA can confirm a written value by the field reading it back while reporting that the app did not take it (`committed: "not_committed"`) or that nothing else shows it did (`"unproven"`). Such a `set_value` or typed text now says so: the computer action receipt has an optional `valueCommit` (returned to callers that pass `receiptValueCommit=1`), the model is told to check what the app shows before writing again, and a batch stops before a press or key that could submit any `set_value` the app is not known to have taken (a field, a combo box, or one named by role and name), whether the computer runs the batch as one operation or action by action. The batch pauses after such a write without reading the window, so the steps after it keep their tokens. Run action by action, a retry of the batch or the recovery of a lost reply reads the `set_value`'s receipt back from the computer's journal, which does not keep whether the app took the value, so it too stops before that press or key unless the earlier try already sent it. Typed text followed by Tab or Return still runs, since many fields take typed text only when the edit ends.
