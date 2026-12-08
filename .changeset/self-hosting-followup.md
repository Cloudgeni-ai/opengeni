---
"@opengeni/api-router": minor
"@opengeni/config": minor
"@opengeni/github": minor
"@opengeni/react": patch
---

A self-hosted install can create its own GitHub App from inside Opengeni. With `OPENGENI_GITHUB_APP_MANIFEST_SETUP_ENABLED=true` (on in the chart's `values.self-host.yaml`) and no GitHub App configured yet, organization admins see a "Create app" button in the repository picker. It runs GitHub's manifest flow against the install's public URL and then shows the exact `kubectl` command that stores the App's settings in the runtime Secret and restarts Opengeni. Members who aren't admins don't see it, and it goes away once an App is configured. Hosted and local installs are unchanged.

- `githubAppSettingsFromManifestConversion` in `@opengeni/github` returns the App settings from a manifest conversion as name/value pairs.
- The free OpenRouter default moves from `nvidia/nemotron-3-super-120b-a12b:free`, which OpenRouter no longer serves for free, to `nvidia/nemotron-3-ultra-550b-a55b:free`. The old product id stays accepted as an alias.
- Settings search finds organization pages (such as Models) that the simplified settings rail hides, and the sign-up hint no longer refers to a "local stack".
