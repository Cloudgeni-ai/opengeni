# Sites and published files: rules

Read this before you change this area. Background: `docs/site-conversations.md` and `docs/artifact-library.md`.

## Rules

Published-host Site dispatch carries a server-only pending funding token. Its
conversation row is locked before the session writer prefix through enqueue
commit. Recovery revokes the token and checks the locked canonical queue before
releasing funds; timeout or an idle projection alone is never enqueue-failure proof.
See `docs/site-conversations.md`.

Site build/edit shortcuts use ordinary session defaults and user prompts. Site
SDK routing binds the host workspace without an endpoint allowlist; normal API
authorization and the sandbox proxy's permission ceiling still apply. See
`docs/site-conversations.md` for preview versus viewer access.

Published-file chat links use `artifact:<id>` and host artifact navigation;
`sandbox:` links still open the workspace inspector. Media previews share
`packages/react/src/app/components/artifacts/retained-file-preview.tsx`. Preserve closed
publication receipts and legacy non-media identities; see `docs/artifact-library.md`.
