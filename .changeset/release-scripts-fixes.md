---
---

Release tooling: `reconcile-production-packages` no longer fails to dispatch a publish when the publish-packages run list is larger than 1 MB (it asks GitHub only for the fields it reads, allows up to 64 MiB of output, and reports the real `gh` error), and the release admission and provenance scripts retry GitHub API reads that fail with a 5xx, a dropped connection or a timeout up to four times with backoff. Canary reconciliation still accepts sources that carry the admission script from before these retries. `opengeni-agent uninstall --purge` on macOS now names the app bundle to delete, and the `~/.local/bin/opengeni-agent` link when it points into that bundle; on other systems it names the binary itself.

Helm chart: the web asset-skew Ingress no longer routes `/react-demo/assets`, and web pods no longer copy that directory from previous web images. Production already runs a web image without the React demo, and that server answers every `/react-demo` address with 404, so no page asks for those assets.
