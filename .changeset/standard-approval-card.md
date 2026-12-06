---
"@opengeni/contracts": minor
"@opengeni/react": minor
"@opengeni/react-native": minor
---

One standard tool approval card on the web (`ApprovalSurface`) and React Native (`ApprovalStrip`), drawn from the review's existing fields. It reads top to bottom: a quiet status line, the action as its heading, up to three named records with a small icon and "and N more", one calm consequence line with an icon, then the details as label over value. Decline and Approve sit side by side, 44 px tall, with Approve on the trailing side; long consequences and values show six lines with "Show all". Several waiting actions read as one stack: "N waiting" with a ‹ 1 of N › pager in the status line, two card edges behind the card, and Decline all / Approve all under it. While a review loads, the card shows what the call itself says and holds Approve; approving shows a spinner in the button; a send that fails says so on the card with Try again. On React Native a decided card leaves at once and the next waiting action takes its place, and the English decline label reads "Decline" as on the web.

For hosts: `ToolActionReview.samples` may now come from the host's own review (`provenance: "host"`), and `ToolActionReview.consequenceKind` (`"irreversible"` or `"external"`) picks the consequence's warning icon. `ApprovalSurface`, `ApprovalStrip` and `NativeSessionScreen` take `allowApproveAll` (default `true`) to leave Approve all out of a stack. `ApprovalStrip`'s `messages.status` words a single action's status line. New message keys: `approvalSurface.countWaiting`, `approvalSurface.couldntSendApproval`, `approvalSurface.couldntSendDecline`, `toolActionReview.showAll` and `toolActionReview.showLess`.
