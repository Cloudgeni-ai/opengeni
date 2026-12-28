---
"@opengeni/api-router": patch
"@opengeni/capabilities": patch
"@opengeni/core": patch
"@opengeni/db": patch
"@opengeni/network": patch
"@opengeni/runtime": patch
"@opengeni/storage": patch
---

Connectors and triggers recover from brief failures.

- A connector added through Nango lists all its tools, not only the first page, when Nango doesn't say how many there are.
- A GitHub trigger also gets the activity from the two minutes before it was created when its first check was blocked.
- Slack is asked to resend an event that a brief failure kept from being saved, without a second chat or message.
- Reactions in group messages no longer start Slack triggers, and reactions in private channels are labelled as private. A reaction isn't recorded if Slack refuses to say what kind of channel it was in, for example because a permission is missing.
- A read from S3 or S3-compatible storage stops after about a minute without any data. Slow downloads that keep going aren't cut off.
- Two people connecting the same service at once each finish with the sign-in they started.
- A change in Gmail, Google Calendar, Slack or another connected service that was refused only because the sign-in had expired is sent once more after the sign-in is renewed. Any unclear result is still reported as uncertain.
