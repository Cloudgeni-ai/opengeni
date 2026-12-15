---
"@opengeni/react-native": patch
---

With the keyboard up in a phone chat, a tap on a message puts the keyboard away again, as a tap anywhere else in the conversation does. Since message bodies show their copy and time on a tap, each one took the touch itself, and the conversation (which only dismisses taps no control takes) never saw it, so only a swipe down closed the keyboard. A tap on a message while the keyboard is up now only closes the keyboard; links and buttons still work on the first tap, and a long press still selects text.
