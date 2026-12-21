---
"@opengeni/db": patch
---

An app server code run is now recorded as ended even when writing its usage fails. Before, a failed usage write rolled back the run's end, so the run stayed `running` until it was pruned and its usage was lost, while the caller still got the code's answer. Now the run is ended again with its usage written in a savepoint: a usage write that fails once is metered on that second attempt, and the run is never metered twice. If both attempts fail, the run still ends and the unrecorded amounts are logged. A run that used nothing no longer writes usage.
