---
"@opengeni/browserd": patch
---

Clicking a login field in a person's own Chrome while a password manager shows its inline menu works reliably again. When Chrome ended the tab's debugging under the click, the extension could refuse the click's release before browserd had read the extension's earlier events, so browserd dropped the tab's session first and lost the page's report that the press reached the field; the click then came back as an unknown outcome instead of being finished on the new attachment. browserd now reads those events before ending the session. A page read whose attachment changes between two of its steps now reads again on the new attachment instead of failing with "Browser tab attachment changed", and the capture that has a background tab draw before input now gets its whole time together, so a slow answer on a busy machine no longer fails the action as a tab that "has not drawn its page".
