---
"@opengeni/observability": patch
---

Refused API requests (4xx) answered in under a second now share one route, `route="rejected"`, in `opengeni_http_request_duration_seconds`, so a signed-out sweep over every route no longer multiplies the series Prometheus must hold. `opengeni_http_requests_total` and `opengeni_http_request_rejections_total` still count every refusal by its real route, and successful requests, 5xx and slow refusals keep their own route in the histogram. The `OpenGeniCoreReadLatencyHigh` alert therefore no longer counts quick refusals: they can't hide slow workspace and session reads, and they don't count towards its 10-request minimum.
