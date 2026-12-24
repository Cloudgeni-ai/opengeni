---
"@opengeni/contracts": patch
"@opengeni/capabilities": patch
"@opengeni/runtime": patch
"@opengeni/db": patch
"@opengeni/api-router": patch
"@opengeni/react": patch
---

An approval now shows who is affected when a connector call names its target only by ID. Outlook "Send draft", "Reply" and "Reply all" show the recipients and subject. Google and Outlook calendar deletions and updates show the event, its time and its guests. Teams messages show the chat and its members, or the team and channel. If the target cannot be read in time, the approval says so. If what the person saw has changed by the time the approved call runs, the call does not run and the agent must ask again.
