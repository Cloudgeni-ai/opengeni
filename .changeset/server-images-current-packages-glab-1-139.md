---
---

The server images' Debian package steps (the worker, API and artifact materializer packages, Debian's base updates and the web CA store) now re-run when Debian or Docker publish a new version of a package they install, so a cached build no longer keeps packages Debian has already fixed. The worker gets GStreamer 1.26.2-1+deb13u3. The headless sandbox and desktop images move glab from 1.138.0 to 1.139.0, built with Go 1.27.5 and golang.org/x/net 0.64.0, which fixes CVE-2026-97044, -97047, -97048, -97049, -97050 and -97053; glab now ignores host settings in a repository's own glab config.
