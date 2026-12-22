import { resolve } from "node:path";
import tailwindcss from "@tailwindcss/vite";
import viteReact from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const demoApiTarget = process.env.OPENGENI_REACT_DEMO_API_TARGET ?? "http://127.0.0.1:8000";
const timelineScrollTestBuild = process.env.OPENGENI_TIMELINE_SCROLL_TEST_BUILD === "1";
const demoInputs = {
  agentSettings: resolve(__dirname, "agent-settings.html"),
  agentRows: resolve(__dirname, "agent-rows.html"),
  appUpgrade: resolve(__dirname, "app-upgrade.html"),
  sessionStatus: resolve(__dirname, "session-status.html"),
  approvalReview: resolve(__dirname, "approval-review.html"),
  siteToolConsent: resolve(__dirname, "site-tool-consent.html"),
  siteToolFailure: resolve(__dirname, "site-tool-failure.html"),
  siteToolReadiness: resolve(__dirname, "site-tool-readiness.html"),
  genieLoading: resolve(__dirname, "genie-loading.html"),
  exchangeFold: resolve(__dirname, "exchange-fold.html"),
  main: resolve(__dirname, "index.html"),
  timeline: resolve(__dirname, "timeline.html"),
  fleetPolicy: resolve(__dirname, "fleet-policy.html"),
  queue: resolve(__dirname, "queue.html"),
  machines: resolve(__dirname, "machines.html"),
  memberMachines: resolve(__dirname, "member-machines.html"),
  chromeSetupCard: resolve(__dirname, "chrome-setup-card.html"),
  machineCard: resolve(__dirname, "machine-card.html"),
  workbench: resolve(__dirname, "workbench.html"),
  workbenchDock: resolve(__dirname, "workbench-dock.html"),
  workbenchEmbed: resolve(__dirname, "workbench-embed.html"),
  terminal: resolve(__dirname, "terminal.html"),
  transcription: resolve(__dirname, "transcription.html"),
  realtime: resolve(__dirname, "realtime.html"),
  editableArtifacts: resolve(__dirname, "editable-artifacts.html"),
  artifactViewer: resolve(__dirname, "artifact-viewer.html"),
  browser: resolve(__dirname, "browser.html"),
  computer: resolve(__dirname, "computer.html"),
  thisComputer: resolve(__dirname, "this-computer.html"),
  composerResponsive: resolve(__dirname, "composer-responsive.html"),
  recorderPanelResponsive: resolve(__dirname, "recorder-panel-responsive.html"),
  modelLevels: resolve(__dirname, "model-levels.html"),
  commandUx: resolve(__dirname, "command-ux.html"),
  sessionHistoryImport: resolve(__dirname, "session-history-import.html"),
  embeddedChat: resolve(__dirname, "embedded-chat.html"),
  embeddedMeeting: resolve(__dirname, "embedded-meeting.html"),
  sessionList: resolve(__dirname, "session-list.html"),
  skills: resolve(__dirname, "skills.html"),
};

export default defineConfig({
  // Demo-only: the permission state board renders the web app's real settings
  // component with a synthetic client in place of the app context.
  resolve: {
    alias: [
      { find: /^@\/context$/, replacement: resolve(__dirname, "web-context-stub.ts") },
      { find: /^@\//, replacement: `${resolve(__dirname, "../../../apps/web/src")}/` },
    ],
  },
  plugins: [viteReact(), tailwindcss()],
  server: {
    // Same-origin HTTP + WebSocket path used by the live reference consumers.
    // Override the target when a worktree stack selected a non-default API port.
    proxy: {
      "/demo-api": {
        target: demoApiTarget,
        changeOrigin: false,
        ws: true,
        rewrite: (path) => path.slice("/demo-api".length) || "/",
      },
    },
  },
  build: {
    outDir: process.env.OPENGENI_REACT_DEMO_OUT_DIR ?? "../demo-dist",
    // Production embeds this output and then runs the one canonical bundle
    // budget/precompression pass. Skip Vite's duplicate all-asset gzip work.
    reportCompressedSize: false,
    // The harness deliberately exposes the full lazy language/theme catalog.
    // Keep the warning boundary aligned with the production app's enforced
    // 800 kB raw lazy-chunk budget; the largest generated chunk remains below
    // that limit and production additionally gates every asset by gzip size.
    chunkSizeWarningLimit: 800,
    rollupOptions: {
      // The timeline-scroll browser lane repeatedly navigates among these
      // harnesses. Build every page into one production graph so the lane tests
      // shipped chunks without accumulating a fresh dev-module graph on each
      // navigation. The ordinary demo build continues to use the full input set.
      input: timelineScrollTestBuild
        ? {
            timelineScrollTest: resolve(__dirname, "timeline-scroll-test.html"),
            timelineTableTest: resolve(__dirname, "timeline-table-test.html"),
            timelineScrollMergeTest: resolve(__dirname, "timeline-scroll-merge-test.html"),
            timelineCollapsedHistoryTest: resolve(
              __dirname,
              "timeline-collapsed-history-test.html",
            ),
            timelineHeldTurnTest: resolve(__dirname, "timeline-held-turn-test.html"),
          }
        : demoInputs,
    },
  },
});
