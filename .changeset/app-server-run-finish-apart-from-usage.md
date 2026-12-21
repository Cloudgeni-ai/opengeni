---
"@opengeni/db": patch
---

Recording app server code usage never keeps a run from being recorded as ended. If the usage write fails, the run is ended again with its usage written in a savepoint: a write that fails once is recorded on that second attempt, and a run is never metered twice. If both attempts fail, the run still ends and the unrecorded amounts are logged. A run that used nothing writes no usage. NUL characters in a run's logs, error or target are dropped before it is stored, since they would fail the write.
