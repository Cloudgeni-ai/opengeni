---
"@opengeni/react": patch
"@opengeni/react-native": patch
---

On the phone, approving an action whose account lacks the access opens the provider's page in the sign-in browser and runs the action once it is allowed, and the "allow more access" card in the chat has its button. Declining or closing the page says so and leaves the action waiting. Approving such an action from the inbox or a notification opens its chat instead of using up the approval.
