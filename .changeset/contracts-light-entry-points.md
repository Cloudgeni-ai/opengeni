---
"@opengeni/contracts": minor
"@opengeni/react": patch
"@opengeni/react-native": patch
---

New `@opengeni/contracts` entry points for code that needs only a few contract values: `account-deletion`, `ai-processing-consent`, `desktop-app`, `integration-capability-id`, `recordings` and `repository-paths`. Importing one of these, or `@opengeni/contracts/connect`, no longer loads the whole package. The native app and the React and React Native kits now use them, so the native app no longer loads every contract schema at startup. The package root exports exactly what it did before.
