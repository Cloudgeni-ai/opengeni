---
"@opengeni/react-native": patch
---

A turn read back from history keeps its collapsed work row ("Worked for …") in the native timeline. Its steps are read only when the row is opened, so until then the turn holds just its startup phases, and the rule that hides startup once the reply has output hid the whole row. Steps not read yet now count as work the reader can open, as on web; opening the row reads them and fills in the summary.

The chevrons, icons and icon spacers of work rows, tool rows, notes, agent rows and landmark pills now grow with the system text size, through one shared helper, so at the largest text sizes a row's chevron keeps its proportion to the label. `NativeToolRenderer`'s note now says that a renderer decides during the row's render: returning an element whose component draws nothing leaves an empty row instead of the shared one.
