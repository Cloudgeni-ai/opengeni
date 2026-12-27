---
"@opengeni/core": patch
"@opengeni/runtime": patch
---

A `run_on` command that prints very much no longer fills the API process's memory. Its result comes back with the start and end of the output, as `exec_command` shows it, instead of failing although the command ran. A file too large to return is refused with a reason before all of it is read. Output and files that came back whole still do.
