# Platform controls in the native chat

The shared React controller owns drafts, sends, queueing, model selection and
approval decisions. The React Native package owns how those actions are drawn.
Changing the controls does not change the controller or any model input.

On iOS the composer keeps its multiline UIKit editor (`TextInput`) inside an
Expo Liquid Glass capsule. Its toolbar keeps the whole tap targets inside the
capsule, with matching insets at both edges. SwiftUI draws the system action
buttons; active Send and Approve inherit the native tint unless the host sets
`iosControlTint` on the timeline theme. SwiftUI does not own the editor or the
keyboard dock. Replacing the editor with a SwiftUI field would
also replace the existing image paste surface and multiline measurement. On
Android the default composer uses a Material 3 `TextField`; a host that needs
the older `TextInput` ref can still ask for it. Both editors use the existing
maximum-line calculation and keyboard dock. The dock bounds both inline and
floating layouts, so a tall approval review can shrink and scroll before the
keyboard covers the editor or the card's actions.

The shared model picker computes rows and capabilities once and presents them
in a system sheet. Hosts can replace the picker or the attachment trigger
without changing either controller. UIKit and Material present message
actions; Select hands control to the text-selection implementation so Copy,
Share and Add note still work on the selected passage.
