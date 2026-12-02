---
---

Release tooling: `reconcile-production-packages` no longer fails to dispatch a publish when the publish-packages run list is larger than 1 MB (it asks GitHub only for the fields it reads, allows up to 64 MiB of output, and reports the real `gh` error), and the release admission and provenance scripts retry GitHub API reads that fail with a 5xx up to four times with backoff. `opengeni-agent uninstall --purge` on macOS now names the app bundle and the `~/.local/bin/opengeni-agent` link to delete, and on other systems the binary itself.

Helm chart: the web asset-skew Ingress no longer routes `/react-demo/assets`, and web pods no longer copy that directory from previous web images. Production already runs a web image without the React demo, and that server answers every `/react-demo` address with 404, so no page asks for those assets.
