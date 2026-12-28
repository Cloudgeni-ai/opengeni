---
"@opengeni/react": minor
"@opengeni/react-native": minor
---

The phone app can switch a chat's subscription account. When a chat's subscription has more than one account (or the chat is pinned to one), the model sheet shows a quiet Account row at its foot; its value opens the system menu with Automatic and each account with what it has left, and choosing one says whether the waiting turn or the next turn uses it. It reads and chooses exactly as the web header's account menu does.

For hosts: the account menu's provider-neutral content model and its two data-source adapters (`codexAccountState`, `sharedAccountState`) are now importable without the DOM from `@opengeni/react/subscription-account-model`, with their words in the message catalog (`subscriptionAccount.*`); `@opengeni/react/session` also exports `useCodexAccounts` and `useSessionModelAccount`. `@opengeni/react-native/timeline` adds `useSubscriptionAccountChoice` and `subscriptionAccountChoiceView`, and `ModelPickerSheet` takes a `footer` row. The web header shows the same menu as before.
