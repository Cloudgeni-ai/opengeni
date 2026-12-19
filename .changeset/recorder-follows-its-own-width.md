---
"@opengeni/react": patch
---

The meeting recorder lays itself out by its own width instead of the window's. In a narrow column of a wide window (a host side panel, a split view, a narrow desktop window) the idle form no longer squeezes the meeting-name field to a few characters: the name keeps its own line and the tab-audio choice, language menu and Start wrap below it, and below 32rem the recorder takes the stacked phone layout. A recording in progress and the recording bar on a meeting's page follow the same container. Wide layouts are unchanged.
