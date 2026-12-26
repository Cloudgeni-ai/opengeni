---
"@opengeni/react": patch
"@opengeni/react-native": patch
---

An action whose account lacks access now says what the button does. On a decision card: "Google must allow Opengeni to write and send email from your Gmail first. “Send email” opens the chat, where you allow it." In Opengeni's chat it adds that the email is sent, or the action goes ahead, as soon as the person allows it. `ApprovalSurface`, `ApprovalStrip` and `NativeSessionScreen` take this as `accessAllowedIn`, and the line then stands right above the buttons, where a long email can't hide it; without it nothing changes.
