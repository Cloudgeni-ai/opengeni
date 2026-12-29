---
"@opengeni/contracts": patch
"@opengeni/db": patch
---

An approval card words a schedule only when it can word all of it. A weekday reads the same in any letter case, with or without surrounding spaces, and once however often it is listed; several read in week order. A schedule with something that is no weekday, an empty day list, a time or date that doesn't exist, or an unreadable time zone now lists its fields as they were sent, where it could read as "Every day". A repeating schedule's start and end are part of the wording ("Every hour from 1 Jan 2027, 00:00 UTC until 2 Jan 2027, 00:00 UTC"), so changing only one of them shows as a change. The "Runs" line on an approval shows the whole schedule, so a long one keeps its time zone.
