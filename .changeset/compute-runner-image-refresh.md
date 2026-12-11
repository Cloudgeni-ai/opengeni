---
---

The compute GitHub Actions runner image moves to runner 2.339.0 (.NET 8.0.34, Node 24.24.0) and takes Ubuntu's security updates up to 11 December 2026, from a snapshot of Ubuntu's archive. Its runner, Ubuntu packages and Docker packages are now pinned, so a build is reproducible and a refresh is a change of pins. The image holds one copy of Docker, the packaged one (Engine 29.10.2, containerd 2.4.3, runc 1.5.3, Compose 5.8.1); `docker buildx` now runs the packaged Buildx instead of an older copy from the runner image, and the image is about 270 MB smaller unpacked (602 MB instead of 689 MB compressed). Runner 2.339.0 no longer bundles Node 20: actions that declare `node20` run on Node 24, as they already did by default since June 2026.
