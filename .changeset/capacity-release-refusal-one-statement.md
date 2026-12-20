---
"@opengeni/db": patch
---

Turns refused together by a full sandbox fleet now all wait out their release line's pause. A refusal that slows its line used to take its ticket in one statement and slow the line in a second. In between, the line briefly admitted the refused ticket (at once on a new line, on credit on an idle one), so a refusal recorded at that moment saw a line moving with room ahead and came back after a few seconds instead of after the pause. Usually it then found its ticket still waiting and held again; if the slowing worker was held up longer, it could be released into the full fleet before the pause. A refusal that slows the line now takes its ticket in the same statement, whenever the line's pace has not changed since the refusal read it; otherwise it takes its ticket and decides again on the line as it stands, as before.
