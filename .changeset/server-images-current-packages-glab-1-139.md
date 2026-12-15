---
---

The server images' Debian package steps (the worker, API and artifact materializer packages, Debian's base updates and the web CA store) now re-run when Debian or Docker publish a new version of a package they install, so a cached build no longer keeps packages Debian has already fixed. The worker gets GStreamer 1.26.2-1+deb13u3. The headless sandbox and desktop images move glab from 1.138.0 to 1.139.0, which fixes golang.org/x/net CVE-2026-97044 and CVE-2026-97047 and the Go standard library CVEs CVE-2026-97044, -97047, -97048, -97049, -97050 and -97053; `glab` keeps naming a self-managed GitLab host only for its own token.
