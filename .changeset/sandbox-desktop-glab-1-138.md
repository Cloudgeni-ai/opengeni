---
---

The headless sandbox and desktop images move glab from 1.125.0 to 1.138.0, which fixes golang.org/x/net CVE-2026-78661 (HIGH) and CVE-2026-97045 and Go standard library CVE-2026-97054 in the bundled binary. glab 1.126 and later send a token from the environment only to a host that is named for it, so `glab` in the images now names the host of the repository's `origin` remote in `GITLAB_HOST` when Git gives the chat's GitLab token for that host. Commands such as `glab mr list` and `glab api` keep working in repositories on a self-managed GitLab, and a GitLab token is never sent to a host it was not given for. A `GITLAB_HOST` that is already set wins, gitlab.com works as before, and a GitLab under a subpath needs glab's own `GITLAB_SUBFOLDER` setting, as anywhere else.
