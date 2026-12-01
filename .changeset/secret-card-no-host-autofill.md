---
"@opengeni/react": patch
"@opengeni/react-native": patch
---

The secret ask card no longer invites password managers to fill the app's own saved login: the value is `new-password` on the web (never filled from saved logins) and asks for no autofill on iOS and Android, the username asks for none either, and every field carries the 1Password, LastPass, Bitwarden, Dashlane and Proton Pass opt-outs. The card names the site the login is for ("Your login for example.com"). Save to is now a visible choice of the destinations this person can write, each saying who can use the value, with the agent's request preselected and marked "Suggested"; the native card also keeps to the server's allowed destinations. New strings: `humanInputModel.forSite`, `humanInputModel.yourLoginForSite`, `humanInputModel.saveToRequested`, `humanInputModel.onlyMeDescription`, `humanInputModel.thisTaskDescription`, `humanInputModel.thisWorkspaceDescription` and the matching `native.timeline.secretFieldModel.*` keys; "This task" now reads "This chat" and "This workspace" reads "Whole workspace".
