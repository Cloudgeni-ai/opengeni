---
"@opengeni/core": patch
---

The **PR reviewer** template now says when a review starts. Its first action is a short `🔍 Reviewing abc1234…` comment on the pull request (and an 👀 reaction when a comment mentioned it), which it edits into a one-line result that links the review when it finishes, or into the reason when it cannot finish. Its ready-made "When a pull request opens" trigger starts 30 seconds after a push instead of 120, and its run stops without posting when the pull request is closed, merged or a draft by then, or its current head is already reviewed. The template also gains a "Review incomplete" verdict for a review that could not read the whole change, keeps a maintainer's decision on a finding for the rest of the pull request, makes a fix on the branch when a maintainer asks for one, and never waits for an answer in the chat of a triggered run. Agents already created from the template keep their instructions and triggers.
