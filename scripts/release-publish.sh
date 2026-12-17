#!/usr/bin/env bash
# Publish the @opengeni/* npm closure with provenance.
#
# Invoked by changesets/action ONLY from the explicit, evidence-bound publication
# dispatch in .github/workflows/release.yml. A missing npm credential is a hard
# release failure: ordinary pushes and Version-PR automation never invoke this
# script, and release images must not be minted after a skipped publication.
#
# Bun launches the local `changeset publish` CLI, which runs `npm publish` per
# package and honors each package.json `publishConfig` ({ access: "public",
# provenance: true }). We use npm (not bun) because bun cannot emit npm
# provenance. NPM_CONFIG_PROVENANCE=true is set by the workflow env.
set -euo pipefail

# npm writes use trusted publishing: npm exchanges this job's GitHub OIDC
# identity for a short-lived per-package token. No npm token is configured.
if [[ -z "${ACTIONS_ID_TOKEN_REQUEST_URL:-}" || -z "${ACTIONS_ID_TOKEN_REQUEST_TOKEN:-}" ]]; then
  echo "release:publish — GitHub OIDC is required for npm trusted publishing." >&2
  echo "The publishing job needs 'permissions: id-token: write'; see \"npm trusted publishing\" in CONTRIBUTING.md." >&2
  exit 1
fi

export OPENGENI_RELEASE=1

# Ensure fresh dist/ + .d.ts for the tarballs and re-assert the closure guard
# right before bytes leave the building.
bun run build:packages
bun scripts/publish-closure-guard.ts
# Check the frozen effective registry closure before rewriting manifests or
# publishing any bytes. Every stable workflow uses this shared entry point;
# each passes its already-admitted OPENGENI_EXPECTED_PACKAGES publication set.
bun run test:effective-dependency-exports
bun run test:ogtool-package

# Rewrite `workspace:*` specs in the publishable packages to concrete `^x.y.z`
# ranges. This MUST run after `changeset version` (which already bumped the
# package.json versions in the CI checkout) and right before publish: the plain
# `npm publish` that `changeset publish` falls back to in this bun workspace
# does NOT strip the workspace: protocol, so without this the published
# any published @opengeni/* dependency would carry `"workspace:*"` and be
# uninstallable. The edit is confined to the ephemeral CI checkout and is never
# committed; run without `--strip-dev-dependencies` and then with `--restore`
# locally to prove only the workspace range rewrite.
bun scripts/rewrite-workspace-deps.ts --strip-dev-dependencies

# Rewrite the entry-point fields (main/module/types/exports) of the publishable
# packages from their committed `src` form to the compiled `dist` form. The
# committed package.json files point at `./src/index.ts` so internal workspace
# consumers (apps/web, apps/api, apps/worker, sibling packages) resolve via
# source — CI typechecks and builds the images from src BEFORE any dist exists.
# External npm consumers, however, must load the built JS + .d.ts, so the
# published tarball has to point at `./dist/...`. This swap runs after the tsup
# build above produced dist/, in the ephemeral CI checkout only, and is never
# committed; run with `--restore` locally to undo it.
bun scripts/rewrite-entry-points.ts

# Publish the unscoped `opengeni` CLI best-effort: it is outside the release
# contract. If npm refuses it (for example when the package does not trust this
# workflow), this step warns and the release continues. Either way it marks the
# CLI private in this ephemeral checkout so `changeset publish` never retries
# it: npm shows a fresh publish minutes late, and a retry fails with E409.
bun scripts/publish-unscoped-first.ts

# Never move npm `latest` back: when this publication's versions are lower than
# the current `latest` (a stale run approved after a newer one), publish them
# under the `backfill` dist-tag instead. Unreadable registry tags fail here.
release_dist_tag="$(bun scripts/npm-latest-guard.ts)"

# changeset publish reads publishConfig (access: public, provenance: true) from
# each package and runs `npm publish` with provenance under the hood. Keep npm
# only as the provenance-capable registry transport; Bun owns CLI execution.
if [[ "$release_dist_tag" == latest ]]; then
  bun node_modules/@changesets/cli/bin.js publish
elif [[ "$release_dist_tag" == backfill ]]; then
  bun node_modules/@changesets/cli/bin.js publish --tag backfill
else
  echo "release:publish — unexpected dist-tag decision: $release_dist_tag" >&2
  exit 1
fi
