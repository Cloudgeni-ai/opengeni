---
"@opengeni/react": patch
"@opengeni/react-native": patch
---

Relative time labels are exact and follow one rule everywhere.

- Under a minute reads "Just now"; then whole minutes, whole hours, and
  calendar days in the viewer's time zone ("Yesterday", "3 days ago",
  "Tomorrow", "In 5 days") up to 6 days. From a week away the label is the
  date ("14 Aug", or "3 Jan 2027" in another year). Labels never round to
  weeks, months or years, so 13 days no longer reads "1 week ago" and 59 days
  no longer reads "1 month ago". The tooltip still shows the exact time.
- The compact labels in chat rows, the timeline and machine cards ("now",
  "7m", "3h", "2d", then the date) share the same rule, and no longer show
  seconds. The native timeline age, the native inbox, the machine chip,
  machine "updated" times, secret expiry and the web app's sign-in age and
  invitation expiry do too.
- New `relativeTimeSpan` (and `RelativeTimeSpan`, `RELATIVE_DAYS_LIMIT`) gives
  the unit and count a relative label shows, and `@opengeni/react/time-format`
  exports the pure time formatters without React. `formatNativeRelativeTime`
  takes an optional `text` for the date's month names; `relativeSeconds` is no
  longer shown.
- Removed the unused `time.weeksAgo`, `time.inWeeks`, `time.monthsAgo`,
  `time.inMonths`, `time.yearsAgo`, `time.inYears` and `lib.format.seconds`
  messages, and the inbox and machine "ago" messages the shared formatter
  replaces. `machineCard.updatedSampledagoAgo` is now `machineCard.updatedWhen`.
