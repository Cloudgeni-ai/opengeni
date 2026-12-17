---
"@opengeni/db": patch
---

The turn timing profile sweep reads and profiles one turn's events at a time instead of a whole page's at once, so its memory follows the largest single turn. A turn whose history cannot be read now fails on its own instead of failing its page. `loadTurnTimingInputs` takes one turn, and a recorded profile reported to `onRecorded` no longer carries its step list, which stays in the stored row.
