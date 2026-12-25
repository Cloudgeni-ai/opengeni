---
"@opengeni/contracts": patch
"@opengeni/react": minor
"@opengeni/react-native": patch
---

An approval's row in the inbox, on web and phone, also shows the line the action's card warns or explains with, such as "This can't be undone".

When the row leaves something out, a line under it says so and opens the chat: "Read the message in the chat" for an email, "See what it changes in the chat" for other actions. An email the person has changed on its card and not sent yet offers "Open session", since the row only knows the agent's version. A notification no longer approves an email that can be changed on its card; it opens the session.

An item that asks a person to reconnect an account, or to allow it more access, names the account. Before, several Gmail accounts gave rows that looked the same.
