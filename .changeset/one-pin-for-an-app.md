---
"@opengeni/react": minor
"@opengeni/sdk": minor
"@opengeni/contracts": minor
"@opengeni/db": minor
"@opengeni/core": patch
---

Pin on an app always means the app. The menu on the app's page used to pin the app's chats in the Sessions list; it now changes the same pin as Apps, and a change on the page, in Apps or in the sidebar shows in the others at once, also for apps without chats. Apps in the sidebar have Pin app and Unpin app in their menu. On an app's row in the Sessions list, Pin and Archive are now "Pin chats" and "Hide chats"; existing pins there are kept. Hiding an app's chats no longer takes the app out of the sidebar's links, Pinned apps and Recent apps. Reads of one app return `pinned`, and the sidebar layout returns `apps` with each app's pin.
