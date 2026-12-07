---
"@opengeni/contracts": minor
"@opengeni/sdk": minor
"@opengeni/react": minor
"@opengeni/runtime": minor
---

Event automations can start one run per subject and wait for a quiet period. `events.runPerSubject` splits pending events by their subject (a pull request, an issue, a thread) into separate runs and holds a subject's next run while its previous run's chat is still working; `events.quietSeconds` (0 to 900) waits until no new event about a run arrived for that long, and at most three times that after the first. Both are optional and off by default, so existing automations behave as before; the automation form offers them under Advanced ("One run per subject", "Wait for quiet"). The PR reviewer's ready-made trigger now also listens for new commits and reopened pull requests, with one run per pull request after 120 quiet seconds, so it re-reviews after pushes. A new bundled `code-review` Skill (`builtin:code-review`), adapted from OpenAI Codex's Apache-2.0 review rubric, gives every chat a review procedure: pin the head, review the whole merge-base diff, hunt for commonly missed defect classes, verify findings, and handle re-reviews.
