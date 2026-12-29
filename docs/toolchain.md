# Toolchain

The fast path for contributors: what runs typecheck, lint, and format, and why.

## Package manager & runtime

**Bun 1.5.0** end to end — install, run, test, and script execution, including every native
`Bun.build` bundler and `bun test` runner. `.bun-version` is the
canonical exact pin; `bun run check:bun-version` verifies every package, workflow, container,
and native-builder mirror. There is no `npm`/`pnpm`/`yarn` lockfile in this repo; use
`bun install`, `bun run <script>`, and `bun test`.

Specialized build boundaries remain explicit:

- publishable libraries use `tsup` (esbuild) for release-shaped ESM and pinned tsrs
  for declarations. Bun 1.4.0's bundler emitted invalid ESM for the re-export-heavy SDK
  and React barrels during migration validation, so this stays until that correctness defect is
  fixed and the full external-consumer matrix proves parity;
- `apps/web` uses Vite/Rolldown because TanStack Router and Tailwind provide supported Vite
  plugins and Opengeni's payload budgets depend on custom Rolldown chunk groups;
- Temporal owns the deterministic workflow webpack bundle consumed by its Worker API;
- `packages/ogtool` and `packages/cli` use Bun's bundler for their portable all-in-one CommonJS
  executables.

The one intentional package-manager exception is the registry transport inside
`bun run release:publish`. Bun launches the local Changesets CLI, while Changesets invokes
`npm publish` for the actual registry push. That's deliberate — `bun publish` cannot emit npm
provenance attestations, so the release workflow (`.github/workflows/release.yml`) sets up Node
and npm for that one boundary only. Do not replace the provenance-capable publish transport
until Bun can emit equivalent registry attestations.

## Typecheck: tsrs

Typecheck uses exact-pinned **tsrs 0.18.0-ts7.1.0-dev.20260929**, a Rust port of the
TypeScript 7.1 checker. `bun run typecheck` invokes `bun scripts/typecheck.ts`, which launches
the package's supported Node launcher over every project's `tsconfig.json` with the existing
bounded worker pool. For a published package it also checks that the declarations of its `src`
can be written (`--declaration`), so an exported type that can't be named outside the package
fails here and not first in the package build. Per-package `typecheck` scripts invoke the same
compiler without that check. Its native prebuilt targets are Linux x64/arm64 (glibc and musl)
and macOS arm64; there is no native Windows or Intel macOS prebuilt in this release. Use
Linux/WSL or an available supported host for repository checks on those systems, rather than
silently falling back to a different checker.

The repository does not execute the `tsc`, `tsgo` or `vue-tsc` compilers. Declarations,
compiler fixtures and packed external-consumer checks also use tsrs. TypeScript packages may
remain installed for framework setup metadata, editor workflows and dependency compatibility;
their presence is not a compiler fallback. The Next.js bundling-only consumer keeps its existing
setup dependency and disabled internal typecheck; strict package consumer checks run with tsrs.

The standalone Vue example uses tsrs's CLI content-mapper protocol with exact-pinned
`@chatium/vue-ts-mapper-rs@0.2.7`, not a wrapper that can fall back to another compiler.
It checks scripts, templates and imported component props, with regression fixtures exercising
deliberate errors and their removal. The mapper does not load JavaScript Vue language plugins
(such as Pug); the example uses ordinary HTML templates. tsrs's content-mapper support is CLI-only,
so this does not replace the editor's Vue language service.

`scripts/typescript-toolchain.test.ts` audits tracked manifests, command-bearing source strings,
shell scripts and workflows for reintroduced compiler launchers and keeps tsrs pins aligned.

The checked-in `ts-proto` patch generates TypeScript 7.1-compatible exact partial constructors.
Exact validation is kept on the public `MessageFns` interface, including nested oneof payloads;
implementations take the already-validated partial shape. `NoInfer` prevents invalid inputs from
being widened to the generic constraint. The generated codec's runtime is unchanged. A separate
type-only `postcss-selector-parser` patch expresses its recursive child union by discriminant.
Regenerate protocol sources with `packages/agent-proto/scripts/codegen.sh`, never by hand.

Publishable packages use `scripts/build-typescript-package.ts`: `tsup` still creates JavaScript
and source maps, then pinned tsrs emits declarations. This split is intentional;
`tsup` 8's declaration bundler requires the legacy JavaScript compiler API, which stable
TypeScript 7 no longer exports. The generated package declarations remain release-gated by the
external-consumer and publish-closure tests.

CI runs the same `bun run typecheck` step (`.github/workflows/ci.yml`), so there is nothing
special to configure locally beyond `bun install`.

`bun check` (Bun's built-in checker, also TypeScript 7.1) reports the same diagnostics as tsrs on
every project here, and uses about 40% less peak memory, but it was slower per project on most
projects and used about 13% more CPU when measured in December 2026 (Bun 1.5.0), so tsrs stays.

## Lint: bun lint

**`bun lint`** (Bun's built-in linter) runs the rules. `bun run lint` runs it and CI gates on it:
any error or warning fails (`--max-warnings=0`). The script first checks that the running Bun is
the pinned one: a Bun older than 1.5 has no `lint` command and would run the `lint` script again,
recursively. Config is `.oxlintrc.json` at the repo root,
which `bun lint` reads natively in oxlint's format: a lean plugin set (`react`, `react-hooks`,
`typescript`, `import`) with `correctness` as errors and `suspicious`/`perf` as warnings.
Suppressions use `// oxlint-disable-next-line <rule> -- <reason>` (the `eslint-disable` form
works too). Notable rule choices:

- `react/react-in-jsx-scope` off (React 19's automatic JSX runtime — no `import React` needed).
- `react-hooks/exhaustive-deps` at `warn` (oxlint asks for whole-object deps where the intent is
  member-level; audit before adding a dep, don't mass-autofix).
- `no-control-regex` off (this repo's control-char sanitizers legitimately match them, and even the
  recommended `\u`-escape form trips the rule).
- The React Compiler rules (`react-hooks/refs`, `set-state-in-effect`, `purity` and the rest) are
  off: they check constraints of the React Compiler, which this repo does not use. `rules-of-hooks`
  and `exhaustive-deps` stay on.
- `import/no-named-as-default` off (it only flags libraries whose default export is the class of
  the same name, such as Stripe).
- A test-scoped override drops `no-unsafe-optional-chaining` to `warn` and turns off
  `no-this-alias` — both fire only on test scaffolding, so the rules stay strict for `src`.

`bun lint --changed` lints only the files that differ from the default branch, and `bun lint --fix`
applies the safe fixes.

## Format: bun fmt

**`bun fmt`** (Bun's built-in formatter, Prettier-compatible output, printWidth 100) formats the
code. `bun run format` writes, `bun run format:check` verifies, and CI gates on `format:check`.
Config is `.oxfmtrc.json`, which `bun fmt` reads natively, scoped to **TS/JS/JSON only**. It
deliberately excludes markdown/YAML/TOML/CSS, `*.d.ts`, generated files
(`*.gen.*`), drizzle migrations/meta, the golden event-grammar fixtures, all `fixtures/` and
`evidence/` directories, and the Rust `agent/` crate — reformatting byte-exact fixtures or
templated YAML would break tests or Helm rendering. If you add a new byte-exact fixture directory,
add it to `ignorePatterns`.

## Where this fits

For the full local check sequence contributors run before opening a PR, see
[`CONTRIBUTING.md`](../CONTRIBUTING.md#checks). This doc is intentionally narrow: it explains
*which tool* does typecheck/lint/format and why, not the day-to-day contributor workflow.
