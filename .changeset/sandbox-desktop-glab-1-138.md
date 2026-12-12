---
---

The headless sandbox and desktop images move glab from 1.125.0 to 1.138.0, which fixes golang.org/x/net CVE-2026-78661 (HIGH) and CVE-2026-97045 and Go standard library CVE-2026-97054. glab 1.126 and later send a token from the environment only to a host they are told about, so the images' `glab` now names a self-managed GitLab host in `GITLAB_HOST` (the host the command names, else the repository's `origin` host), but only when Git already uses that same token for that host. A `GITLAB_HOST` you set wins, gitlab.com works as before, and a GitLab under a subpath needs glab's `GITLAB_SUBFOLDER`.
