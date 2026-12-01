---
"@opengeni/browser-extension": patch
---

The agent tab group no longer multiplies. A window's Opengeni group left by an earlier run is reused instead of a new one being made, and an Opengeni group holding no controlled tab is dissolved when the extension starts, when control ends, and when Chrome opens one again (restoring a session, or the person clicking its chip in the bookmarks bar), which also deletes Chrome's saved copy. An Opengeni group is never taken for the person's own group to put a tab back in, and turning the tab group off puts its tabs back.
