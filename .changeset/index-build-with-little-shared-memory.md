---
"@opengeni/db": patch
---

A database upgrade no longer stops when PostgreSQL has too little shared memory to build an index with parallel workers, as in a container with the default 64 MB. The index is then built again without them.
