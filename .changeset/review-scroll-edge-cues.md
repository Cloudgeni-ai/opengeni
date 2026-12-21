---
"@opengeni/react": patch
---

A long approval review that scrolls no longer fades its own text and controls at its edges. Instead, a line under the title shows when some of the review is above, and a line with "More below" before the buttons shows when some is below, even where scrollbars are hidden. The cues take their own room outside the review, so they never cover it, and reaching either end moves nothing. Reviews that fit are unchanged.
