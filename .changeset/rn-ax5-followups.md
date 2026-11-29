---
"@opengeni/react-native": patch
"@opengeni/react": patch
---

Fix the remaining layout problems at the largest accessibility text sizes in the native chat.

- Model level control: the level marks scale with the text, the current level's name is
  drawn on the first frame instead of appearing once every name has been measured, and the
  "hold for" hint floats above the strip so it no longer widens the toolbar into the send
  button on a narrow phone.
- Work group header: at accessibility sizes the status, facets and failure summary wrap as
  one sentence instead of shrinking the failure to dots, and the open group's header scrolls
  away instead of staying pinned over the conversation. The live-mark and rolling-activity
  boxes grow with the text, so their glyphs are no longer clipped.
- Work rows: when a row's title wraps at accessibility sizes, its chevron and icon sit on the
  title's first line instead of centring beside the second, and the rolling activity ticker
  keeps its one line (truncated) instead of wrapping into its one-line frame.
- A number keeps the unit or word after it on its line: message interpolation turns the space
  right after a numeric value into a no-break space, so "40 s" or "3 files" never wraps between
  the number and its unit, in English and in host translations. Tests that match such text
  exactly should expect the no-break space (U+00A0) or normalise whitespace.
- Text whose layout flips between a row and wrapped lines remounts when the text size crosses
  into or out of the accessibility sizes, so a live text-size change no longer leaves a stale
  layout until reload.
- Reply prose sets its line-break strategy explicitly on both platforms: words break between
  words, never hyphenated, and are split only when one word alone is wider than the line.
- A failed or cancelled work row puts its chip (and media) under the title at accessibility
  sizes, so the title keeps the row's width instead of wrapping one letter per line.
- Dragging on the pinned work header copy or on the jump-button lane scrolls the conversation,
  as dragging the content beneath would, instead of being taken as a tap on the header.
- The composer field never takes more than a third of the window, so at accessibility sizes it
  scrolls sooner instead of filling most of a small phone. Ordinary text sizes are unchanged.
- A model off the levels wraps between its whole name and effort at accessibility sizes, with no
  stray separator, and a screen reader reads it as "name, effort". `ModelLevelsView` gains
  `customParts`; the unused `modelLevelPicker.outsideLevels` message is removed.
- A message's footer (copy, host actions, time) wraps inside its column instead of pushing the
  time past the screen's edge.
- On iOS a composer that mounts while the keyboard is already up lifts above it at once, instead
  of leaving Send under the keyboard until the keyboard's next event.
