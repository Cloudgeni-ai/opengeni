---
"@opengeni/react": patch
"@opengeni/react-native": patch
---

An approval card whose review offers only Decline no longer says the request is old and couldn't be recovered. It names the account owner when only they can approve, shows a host's own plain reason (one without `reasonCode`) as it is, and otherwise shows a neutral line that the action can't be approved here, since a coded policy reason says why an action asks first, not why it can't be approved. "Couldn't be recovered" now appears only when there is neither a review nor the call's arguments.
