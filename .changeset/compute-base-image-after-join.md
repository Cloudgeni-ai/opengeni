---
---

A new compute host now joins its fleet before it builds its base image. `install.sh` starts the agent first on a host that has no base image yet, then builds it (pulling and unpacking the OCI image took about 100 s of a new host's 2.6-minute join on staging). Until the file is there, the agent answers a create that names no image as a full host does, so the control service places it on another host or the caller retries; creates of stored images, which Opengeni uses, work at once. A host that already has a base image builds a changed one before its agent restarts, as before. `check-host` no longer requires the base image before an agent start.
