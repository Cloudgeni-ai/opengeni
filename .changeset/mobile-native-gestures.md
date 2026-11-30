---
"@opengeni/react-native": minor
"@opengeni/react": patch
---

Native gestures, keyboard tracking and foldable approvals for the native session screen.

- Every `BottomSheet` now follows a downward drag that starts on its grabber, its header or a list scrolled to the top, and closes on distance or a flick. Tapping the grabber closes it, and screen readers get a Close action and the escape gesture. Lists inside a sheet use the new `BottomSheetScrollView`, so a list that is scrolled down keeps the drag and a list at its top hands it to the sheet.
  - Migration: a host that renders a plain `ScrollView` (or `FlatList`) inside a `BottomSheet` should switch it to `BottomSheetScrollView`. Otherwise a downward drag on a scrolled list moves the sheet instead of scrolling back up.
- A host can pass the keyboard's live frame with `NativeKeyboardFrameProvider` (for example from react-native-keyboard-controller). The conversation and its floating composer then follow the keyboard frame by frame, including while a swipe down the conversation drags it away. Before, on iOS 26, the composer stayed where the keyboard had been until the dismissal finished. Without a provider, the screen keeps its current keyboard handling.
- The approval strip pinned above the composer can be folded into a one-line bar (its title, its status and a chevron) with its chevron or a downward drag on its header. A tap or an upward drag unfolds it. The bar stays until every request is answered, and a request not seen before always arrives unfolded. `NativeSessionScreen` folds it when the reader scrolls the conversation. `ApprovalStrip` takes `collapsed` and `onCollapsedChange`, and `useApprovalStripCollapse` holds that state for a host. `MessageTimeline` takes `onReaderScrollStart`.
- `useNativeSessionIdentity` accepts a chat summary without its instructions, skills or tools.
