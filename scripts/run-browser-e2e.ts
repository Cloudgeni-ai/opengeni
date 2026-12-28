import { spawnSync } from "node:child_process";

const requestedTestFiles = process.argv.slice(2);
const testFiles =
  requestedTestFiles.length > 0
    ? requestedTestFiles
    : [
        "./test/e2e/admin-step-up-page-load.browser.e2e.ts",
        "./test/e2e/annotation-scroll.browser.e2e.ts",
        "./test/e2e/artifact-desktop.browser.e2e.ts",
        "./test/e2e/desktop-rail.browser.e2e.ts",
        "./test/e2e/desktop-corner.browser.e2e.ts",
        "./test/e2e/agents.browser.e2e.ts",
        "./test/e2e/artifact-spreadsheet-canvas.browser.e2e.ts",
        "./test/e2e/artifact-spreadsheet-scroll.browser.e2e.ts",
        "./test/e2e/artifact-static-renderer.browser.e2e.ts",
        "./test/e2e/ai-gateway-connection.browser.e2e.ts",
        "./test/e2e/claude-subscription.browser.e2e.ts",
        "./test/e2e/codex-account.browser.e2e.ts",
        "./test/e2e/editable-artifacts.browser.e2e.ts",
        "./test/e2e/browser.e2e.ts",
        "./test/e2e/browser-viewer-fit.browser.e2e.ts",
        "./test/e2e/capabilities.browser.e2e.ts",
        "./test/e2e/capability-details.browser.e2e.ts",
        "./test/e2e/connected-machine-removal.browser.e2e.ts",
        "./test/e2e/crypto-random-uuid.browser.e2e.ts",
        "./test/e2e/developer-settings.browser.e2e.ts",
        "./test/e2e/knowledge-surfaces.browser.e2e.ts",
        "./test/e2e/ios-purchase-presentation.browser.e2e.ts",
        "./test/e2e/lossless-message.browser.e2e.ts",
        "./test/e2e/machine-card.browser.e2e.ts",
        "./test/e2e/modal-layer.browser.e2e.ts",
        "./test/e2e/organization-workspace-administration.browser.e2e.ts",
        "./test/e2e/organization-recovery.browser.e2e.ts",
        "./test/e2e/personal-workspace-accessibility.browser.e2e.ts",
        "./test/e2e/codex-overview.e2e.ts",
        "./test/e2e/code-editor.browser.e2e.ts",
        "./test/e2e/composer-focus-handoff.browser.e2e.ts",
        "./test/e2e/composer-keyboard.browser.e2e.ts",
        "./test/e2e/queue-surface.browser.e2e.ts",
        "./test/e2e/react-compiled-css.browser.e2e.ts",
        "./test/e2e/react-demo-mobile.browser.e2e.ts",
        "./test/e2e/realtime-demo.browser.e2e.ts",
        "./test/e2e/restored-attachment-preview.browser.e2e.ts",
        "./test/e2e/secrets-fake-login-suite.browser.e2e.ts",
        "./test/e2e/secrets-fake-login.browser.e2e.ts",
        "./test/e2e/chat-media-entry.browser.e2e.ts",
        "./test/e2e/embedded-artifact-viewer.browser.e2e.ts",
        "./test/e2e/embedded-interaction-viewer.browser.e2e.ts",
        "./test/e2e/session-header.browser.e2e.ts",
        "./test/e2e/site-ui-visual-quality.browser.e2e.ts",
        "./test/e2e/session-loading-startup.browser.e2e.ts",
        "./test/e2e/session-pins.browser.e2e.ts",
        "./test/e2e/project-profile.browser.e2e.ts",
        "./test/e2e/project-rename.browser.e2e.ts",
        "./test/e2e/session-sidebar.browser.e2e.ts",
        "./test/e2e/sidebar-context-menu.browser.e2e.ts",
        "./test/e2e/session-usage-limit.browser.e2e.ts",
        "./test/e2e/session-search.browser.e2e.ts",
        "./test/e2e/skill-review.browser.e2e.ts",
        "./test/e2e/workspace-pause-timers.browser.e2e.ts",
        "./test/e2e/session-rail-row-metadata.browser.e2e.ts",
        "./test/e2e/setup-account-token.browser.e2e.ts",
        "./test/e2e/signed-out-page.browser.e2e.ts",
        "./test/e2e/timeline-scroll.browser.e2e.ts",
        "./test/e2e/timeline-exchange-fold.browser.e2e.ts",
        "./test/e2e/timeline-tip-follow.browser.e2e.ts",
        "./test/e2e/first-send-reveal.browser.e2e.ts",
        "./test/e2e/approval-press.browser.e2e.ts",
        "./test/e2e/text-surfaces.browser.e2e.ts",
        "./test/e2e/approval-room.browser.e2e.ts",
        "./test/e2e/usage-allowances.browser.e2e.ts",
        "./test/e2e/user-message-disclosure.browser.e2e.ts",
        "./test/e2e/workspace-switcher-trigger.browser.e2e.ts",
        "./test/e2e/workbench.browser.e2e.ts",
      ];

if (import.meta.main)
  for (const testFile of testFiles) {
    const engineIds =
      testFile.endsWith("artifact-spreadsheet-canvas.browser.e2e.ts") ||
      testFile.endsWith("annotation-scroll.browser.e2e.ts")
        ? (["chromium", "firefox", "webkit"] as const)
        : testFile.endsWith("ai-gateway-connection.browser.e2e.ts")
          ? (["chromium", "webkit"] as const)
          : ([undefined] as const);
    for (const engineId of engineIds) {
      // Keep native browser engines in separate Bun processes so one engine's teardown cannot
      // influence another engine's performance or liveness result.
      const environment: Readonly<Record<string, string>> = engineId
        ? testFile.endsWith("annotation-scroll.browser.e2e.ts")
          ? { ANNOTATION_SCROLL_BROWSER_ENGINE: engineId }
          : testFile.endsWith("ai-gateway-connection.browser.e2e.ts")
            ? { OPENGENI_AI_GATEWAY_BROWSER_ENGINE: engineId }
            : { OPENGENI_ARTIFACT_CANVAS_BROWSER_ENGINE: engineId }
        : {};
      const status = runTestFile(testFile, environment);
      if (status !== 0) process.exit(status);
    }
  }

export function isMissingBrowserLibraryError(output: string): boolean {
  return (
    output.includes("error while loading shared libraries") ||
    output.includes("Host system is missing dependencies to run browsers.")
  );
}

function runTestFile(testFile: string, environment: Readonly<Record<string, string>>): number {
  const testArgs = ["--no-env-file", "test", "--max-concurrency=1", testFile];
  const first = spawnSync("bun", testArgs, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, ...environment },
  });

  if (first.status === 0) {
    process.stdout.write(first.stdout);
    process.stderr.write(first.stderr);
    return 0;
  }

  const output = `${first.stdout}\n${first.stderr}`;
  if (!isMissingBrowserLibraryError(output) || !commandExists("nix")) {
    process.stdout.write(first.stdout);
    process.stderr.write(first.stderr);
    return first.status ?? 1;
  }

  const libraryPath = nixLibraryPath([
    "stdenv.cc.cc.lib",
    "glib",
    "nss",
    "nspr",
    "dbus",
    "atk",
    "at-spi2-core",
    "cups",
    "libdrm",
    "expat",
    "libxkbcommon",
    "xorg.libX11",
    "xorg.libXcursor",
    "xorg.libXi",
    "xorg.libXrender",
    "xorg.libXcomposite",
    "xorg.libXdamage",
    "xorg.libXext",
    "xorg.libXfixes",
    "xorg.libXrandr",
    "xorg.libxcb",
    "mesa",
    "pango",
    "cairo",
    "alsa-lib",
    "libgbm",
    "gtk3",
    "gdk-pixbuf",
    "freetype",
    "fontconfig",
  ]);

  if (!libraryPath) {
    process.stdout.write(first.stdout);
    process.stderr.write(first.stderr);
    return first.status ?? 1;
  }

  process.stderr.write(`Retrying ${testFile} with Nix-provided Playwright runtime libraries.\n`);
  const retry = spawnSync("bun", testArgs, {
    encoding: "utf8",
    stdio: "inherit",
    env: {
      ...process.env,
      ...environment,
      LD_LIBRARY_PATH: [libraryPath, process.env.LD_LIBRARY_PATH].filter(Boolean).join(":"),
    },
  });
  return retry.status ?? 1;
}

function commandExists(command: string): boolean {
  return spawnSync("sh", ["-lc", `command -v ${command}`], { stdio: "ignore" }).status === 0;
}

function nixLibraryPath(attributes: string[]): string {
  const paths = new Set<string>();
  for (const attribute of attributes) {
    for (const suffix of [".out.outPath", ".lib.outPath", ".outPath"]) {
      const result = spawnSync("nix", ["eval", "--raw", `nixpkgs#${attribute}${suffix}`], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      });
      const outPath = result.stdout.trim();
      if (result.status === 0 && outPath) {
        paths.add(`${outPath}/lib`);
      }
    }
  }
  return [...paths].join(":");
}
