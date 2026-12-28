import { defineConfig } from "tsup";

import pkg from "./package.json" with { type: "json" };

// @opengeni/react ships ESM + .d.ts. Its only @opengeni runtime edge is the
// SDK; isolated projection artifact entries are artifact-runtime-free, while
// legacy structural authoring types come from the optional reference peer.
// Dependencies, peers, and React itself are external
// so we never bundle a second copy. CSS is shipped untouched from styles/ (the
// ./styles.css and ./compiled.css / ./tokens.css subpath exports) — the package
// CSS build owns compiled.css and tsup does not process any stylesheet.
//
// All @opengeni/* are externalized (via the regex below). @opengeni/sdk stays a
// real external import in dist (correct — it's a published runtime dep). This
// also keeps the publish closure guard honest: any stray server import survives
// as a literal `@opengeni/<server>` specifier instead of being inlined, so the
// guard can grep for and reject it.
const external = [
  "react",
  "react-dom",
  "react/jsx-runtime",
  /^@opengeni\//,
  ...Object.keys(pkg.dependencies ?? {}),
  ...Object.keys(pkg.peerDependencies ?? {}),
];

export default defineConfig({
  entry: [
    "src/index.ts",
    "src/accounts.tsx",
    "src/composer.ts",
    "src/session.ts",
    "src/session-app.ts",
    "src/connect.ts",
    "src/sites.ts",
    "src/native-previews.ts",
    "src/session-ui.ts",
    "src/machines.ts",
    "src/this-computer.ts",
    "src/usage.ts",
    "src/model-policy.ts",
    "src/subscription-account-model.ts",
    "src/model-levels.ts",
    "src/queue-presentation-model.ts",
    "src/composer-messages.ts",
    "src/messages.ts",
    "src/markdown-math.ts",
    "src/sandbox-label-model.ts",
    "src/runs-on-model.ts",
    "src/model-picker-model.ts",
    "src/model-mark-paths.ts",
    "src/timeline-model.ts",
    "src/time-format.ts",
    "src/organization-model.ts",
    "src/session-agents-model.ts",
    "src/session-realtime.ts",
    "src/new-session-draft.ts",
    "src/scrollbars.ts",
    "src/decision-cards-model.ts",
    "src/decision-card-open-request.ts",
    "src/session-list-model.ts",
    "src/chat-search.ts",
    "src/automation-model.ts",
    "src/session-admin-access-model.ts",
    "src/session-feedback-model.ts",
    "src/session-attention-model.ts",
    "src/session-avatar-model.ts",
    "src/in-chat-connect-model.ts",
    "src/appearance-theme.ts",
    "src/machine-request-model.ts",
    "src/approval-review-model.ts",
    "src/interactive-answer-model.ts",
    "src/written-list-numbers.ts",
    "src/testing/session-scenarios.ts",
    "src/testing/decision-cards-fixture.ts",
    "src/testing/meetings-fixture.ts",
    "src/realtime.ts",
    "src/recordings.ts",
    "src/meetings.ts",
    "src/meetings-recorder.ts",
    "src/automations.ts",
    "src/skills.ts",
    "src/artifacts.ts",
    "src/artifacts-spreadsheet.ts",
    "src/artifacts-document.ts",
    "src/artifacts-presentation.ts",
    "src/interaction.ts",
    "src/clipboard.ts",
    "src/diffs.ts",
    "src/terminal.ts",
    "src/editor.ts",
    "src/desktop.ts",
    "src/desktop-dictation.ts",
    "src/workbench.ts",
    // `./ui/*` is a subpath pattern export: every primitive is its own entry.
    "src/ui/*.tsx",
    "!src/ui/*.test.tsx",
    "!src/ui/*.browser.test.tsx",
    "!src/ui/*.dom-fixture.tsx",
    // `./app/*` is the internal session-app layer the web console and the
    // embedded surfaces share. Every module is its own entry so a host only
    // loads the surfaces it renders; it is not part of the public API.
    "src/app/**/*.tsx",
    "!src/app/**/*.test.tsx",
    "!src/app/**/*.browser.test.tsx",
    "!src/app/**/*.dom-fixture.tsx",
    "!src/app/**/*.test-fixtures.tsx",
  ],
  format: ["esm"],
  target: "es2022",
  dts: true,
  sourcemap: true,
  // Every entry is browser UI (hooks, context, DOM). Marking the output as a
  // client module lets a Next.js App Router Server Component render
  // <OpenGeniChat /> directly instead of failing with
  // "createContext is not a function" during prerender.
  banner: { js: '"use client";' },
  clean: true,
  external,
  esbuildOptions(options) {
    options.jsx = "automatic";
    // App-layer components keep their component-scoped stylesheet beside the
    // compiled module; the host bundler loads it with the component chunk.
    options.loader = { ...options.loader, ".ico": "dataurl", ".css": "copy" };
  },
});
