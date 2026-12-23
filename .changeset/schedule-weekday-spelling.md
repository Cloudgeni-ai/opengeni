---
"@opengeni/contracts": patch
---

A calendar schedule's weekday is recognized whether it is written `MONDAY` or `monday`. An approval card is built from the raw request, so a lowercase day used to be dropped and the card said the schedule was every day. The same day written twice counts once, so Monday through Saturday plus another `monday` stays six days. Leaving the day list out still means every day.
