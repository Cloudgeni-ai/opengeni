---
---

The headless sandbox and desktop images move glab from 1.125.0 to 1.138.0, which fixes golang.org/x/net CVE-2026-78661 (HIGH) and CVE-2026-97045 and Go standard library CVE-2026-97054. glab 1.126 and later send a token from the environment only to a host they are told about, so the images' `glab` sets `GITLAB_HOST` to a self-managed GitLab host only when Git already gives that same token for it. A `GITLAB_HOST` you set wins and gitlab.com works as before; a credential profile's own `GITLAB_TOKEN` for a self-managed GitLab now needs `GITLAB_HOST` in the profile too.
