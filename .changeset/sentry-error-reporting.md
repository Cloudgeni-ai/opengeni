---
"@opengeni/observability": minor
"@opengeni/config": minor
"@opengeni/api-router": minor
"@opengeni/worker-bundle": minor
---

Add optional server error reporting to a Sentry-compatible DSN (Sentry, self-hosted Sentry or GlitchTip). It is off unless `OPENGENI_SENTRY_DSN` is set; `OPENGENI_SENTRY_ENVIRONMENT` names the environment, and the release is the build's version and revision. The API, both worker roles, the artifact sidecars and the web server report uncaught exceptions, unhandled rejections and every Error logged at error level. Events are errors only and carry exception types, code locations, the static log message and the public log attributes; request data, user fields, breadcrumbs and error message text are removed. The Helm chart exposes `observability.sentry.dsn` and `observability.sentry.environment`, and `bun run operator:sentry-test-event` in the API image sends a test event and prints whether it was accepted. `@opengeni/observability/sentry` loads `@sentry/bun` (an optional peer dependency) only when a DSN is set.
