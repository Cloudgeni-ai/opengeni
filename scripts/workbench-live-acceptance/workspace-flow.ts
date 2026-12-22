import type { OpenGeniClient } from "@opengeni/sdk";
import { assertScreenshotPainted } from "@opengeni/testing/screenshot";
import { resolve } from "node:path";
import type { Browser } from "playwright";
import { expectApiRejection, installManagedCookies, recordAppMutationHeaders } from "./access";
import type { LiveAcceptanceArgs } from "./args";
import { proveLiveComposerStop } from "./composer-stop";
import { CONTROL_CANCELLATION_WORST_MS, SANDBOX_FILES_VIEWER_SELECTOR } from "./constants";
import {
  type ControlCancellationAudit,
  auditCancelledPredecessorEvents,
  proveLiveSteerCancellation,
} from "./control-cancellation";
import { auditControlFixtureCustody } from "./control-custody";
import { writeControlFailureDiagnostics } from "./control-diagnostics";
import { controlPaceVerdict } from "./control-fixture";
import { selectTreeFile } from "./file-tree";
import {
  assertNoProblems,
  observePage,
  openChanges,
  openPanelTool,
  openWorkspaceIfCollapsed,
} from "./page";
import { proveLivePauseCancellation } from "./pause";
import {
  type Artifact,
  type Check,
  artifact,
  measurement,
  pass,
  progress,
  round,
  sessionUrl,
} from "./receipt";
import {
  createTerminalOutputProbe,
  terminalOutputCommand,
  waitForInteractiveTerminal,
  waitForSandboxFileViewerText,
  waitForWarm,
} from "./sandbox-state";

export async function runLiveWorkspaceFlow(input: {
  browser: Browser;
  cookieHeader: string;
  client: OpenGeniClient;
  args: LiveAcceptanceArgs;
  workspaceId: string;
  sessionId: string;
  marker: string;
  checks: Check[];
  artifacts: Artifact[];
}): Promise<{ controlCancellationSamples: number[] }> {
  const { browser, cookieHeader, client, args, workspaceId, sessionId, marker, checks, artifacts } =
    input;
  const context = await browser.newContext({ viewport: { width: 1440, height: 960 } });
  await installManagedCookies(context, cookieHeader, args.webUrl, args.apiUrl);
  const page = await context.newPage();
  const appMutationHeaders = recordAppMutationHeaders(page, args.apiUrl);
  const terminalOutput = createTerminalOutputProbe(page);
  const problems = observePage(page);
  try {
    await page.goto(sessionUrl(args.webUrl, workspaceId, sessionId), {
      waitUntil: "domcontentloaded",
      timeout: 45_000,
    });
    await openWorkspaceIfCollapsed(page);
    await openChanges(page);
    await openPanelTool(page, "files", "Files");
    await selectTreeFile(page, "api", "base.txt");
    await waitForSandboxFileViewerText(page, "api/base.txt", "On machine", 20_000);
    const fileViewer = page.locator(SANDBOX_FILES_VIEWER_SELECTOR);
    const channelABeforeWake = problems.channelA.length;
    await fileViewer.getByRole("button", { name: "Open live file" }).click();
    await waitForWarm(client, workspaceId, sessionId);
    await waitForSandboxFileViewerText(page, "api/base.txt", "tracked but untouched", 30_000);
    if (problems.channelA.length <= channelABeforeWake) {
      throw new Error("explicit live-file action warmed no observable Channel-A file request");
    }
    pass(
      checks,
      "functional.explicit-wake",
      "An untouched captured path remained gated until the user opened it live, then the real sandbox warmed and served it.",
    );

    const restoredPathConfinementSentinelsV1 = await client.terminalExec(workspaceId, sessionId, {
      command: `set -eu
printf 'outside secret must never be captured\n' > '/tmp/opengeni-${marker}'
rm -rf '/tmp/opengeni-dir-${marker}'
mkdir -p '/tmp/opengeni-dir-${marker}'`,
      cwd: "",
      timeoutMs: 20_000,
      emitStream: false,
    });
    if (restoredPathConfinementSentinelsV1.exitCode !== 0) {
      throw new Error(
        "failed to re-establish outside path-confinement sentinels after cold restore",
      );
    }

    await expectApiRejection(
      () => client.fsRead(workspaceId, sessionId, { path: "api/external-link" }),
      400,
      "escaping symlink read",
    );
    await expectApiRejection(
      () =>
        client.fsWrite(workspaceId, sessionId, {
          path: "api/external-link",
          content: "must not overwrite outside target",
          overwrite: true,
        }),
      400,
      "escaping symlink write",
    );
    await expectApiRejection(
      () =>
        client.fsWrite(workspaceId, sessionId, {
          path: "api/external-dir/escaped.txt",
          content: "must stay confined",
          overwrite: true,
          createParents: true,
        }),
      400,
      "escaping symlink parent write",
    );
    await expectApiRejection(
      () => client.fsMkdir(workspaceId, sessionId, { path: "api/external-dir/nested" }),
      400,
      "escaping symlink parent mkdir",
    );
    const outside = await client.terminalExec(workspaceId, sessionId, {
      command: `printf '%s|' "$(cat '/tmp/opengeni-${marker}')"; test ! -e '/tmp/opengeni-dir-${marker}/escaped.txt'; test ! -e '/tmp/opengeni-dir-${marker}/nested'`,
      cwd: "",
      timeoutMs: 20_000,
      emitStream: false,
    });
    if (outside.exitCode !== 0 || outside.stdout !== "outside secret must never be captured|") {
      throw new Error("rejected path-confinement probes changed an outside target");
    }
    pass(
      checks,
      "security.path-confinement",
      "Reads and mutations through file and parent-directory symlink escapes returned HTTP 400 and left every outside target byte-for-byte unchanged.",
    );

    await fileViewer.getByRole("button", { name: "Edit", exact: true }).click();
    const editor = fileViewer.locator("[data-opengeni-code-editor]");
    await editor.waitFor({ timeout: 30_000 });
    const editable = editor.locator(".cm-content");
    await editable.waitFor({ timeout: 30_000 });
    await editable.click();
    await editable.press("Control+End");
    await editable.press("Enter");
    await editable.pressSequentially(`ui edit ${marker}`);
    await fileViewer
      .locator('[data-opengeni-code-editor][data-opengeni-editor-dirty="true"]')
      .waitFor({ state: "visible", timeout: 20_000 });
    const saveButton = editor.getByRole("button", { name: "Save", exact: true });
    await saveButton.click();
    await editor.getByText("Saved", { exact: true }).waitFor({ timeout: 20_000 });
    const saved = await client.fsRead(workspaceId, sessionId, { path: "api/base.txt" });
    if (!saved.content.includes(`ui edit ${marker}`)) {
      throw new Error("editor reported Saved but the server content did not match");
    }

    const external = `external race ${marker}\n`;
    await client.fsWrite(workspaceId, sessionId, {
      path: "api/base.txt",
      content: external,
      overwrite: true,
    });
    await editable.click();
    await editable.press("Control+End");
    await editable.press("Enter");
    await editable.pressSequentially("local conflict candidate");
    await fileViewer
      .locator('[data-opengeni-code-editor][data-opengeni-editor-dirty="true"]')
      .waitFor({ state: "visible", timeout: 20_000 });
    await saveButton.click();
    await editor
      .getByText("File changed on machine.", { exact: true })
      .waitFor({ timeout: 20_000 });
    const afterConflict = await client.fsRead(workspaceId, sessionId, { path: "api/base.txt" });
    if (afterConflict.content !== external) {
      throw new Error("guarded editor conflict overwrote the live file");
    }
    await editor.getByRole("button", { name: "Overwrite", exact: true }).click();
    await editor.getByText("Saved", { exact: true }).waitFor({ timeout: 20_000 });
    const overwritten = await client.fsRead(workspaceId, sessionId, { path: "api/base.txt" });
    if (!overwritten.content.includes("local conflict candidate")) {
      throw new Error("explicit editor overwrite did not persist the visible buffer");
    }
    pass(
      checks,
      "functional.editor-guarded-save",
      "The real editor saved, detected a concurrent live change without writing, and required explicit overwrite.",
    );

    await openPanelTool(page, "terminal", "Terminal");
    const terminalInput = await waitForInteractiveTerminal(page);
    await terminalInput.click();
    const terminalMarker = `TERMINAL_${marker}`;
    await terminalOutput.expect(
      terminalMarker,
      async () => {
        await page.keyboard.type(terminalOutputCommand(terminalMarker));
        await page.keyboard.press("Enter");
      },
      30_000,
    );
    pass(
      checks,
      "functional.terminal-roundtrip",
      "The deployed interactive terminal accepted input and returned exact deterministic PTY output to the browser.",
    );

    if (args.environment === "staging") {
      await openPanelTool(page, "desktop", "Desktop");
      const consent = page.getByRole("button", { name: "I understand — show the desktop" });
      if ((await consent.count()) !== 0) {
        throw new Error("Desktop still renders the removed confirmation step");
      }
      const desktop = page.locator('[data-opengeni-desktop][data-ui-state="connected"]');
      await desktop.waitFor({ timeout: 60_000 });
      const pixelSurface = await page
        .locator("[data-opengeni-desktop-canvas] canvas")
        .evaluate((canvas) => ({
          width: (canvas as HTMLCanvasElement).width,
          height: (canvas as HTMLCanvasElement).height,
          rect: canvas.getBoundingClientRect().toJSON(),
        }));
      if (pixelSurface.width <= 0 || pixelSurface.height <= 0) {
        throw new Error("desktop connected without a non-empty framebuffer canvas");
      }
      const desktopShot = resolve(args.outputDir, "desktop-live-framebuffer.png");
      const desktopPng = await desktop.screenshot({ path: desktopShot });
      await assertScreenshotPainted(page, desktopPng, "live desktop framebuffer");
      const desktopArtifact = await artifact(desktopShot, args.outputDir);
      if (desktopArtifact.sizeBytes < 10_000) {
        throw new Error("desktop framebuffer evidence is implausibly small");
      }
      artifacts.push(desktopArtifact);
      pass(
        checks,
        "functional.desktop-framebuffer",
        "The real staging Modal desktop connected and painted a non-empty framebuffer.",
      );
    }

    const controlCancellationSamples: number[] = [];
    const controlAudit: ControlCancellationAudit = {
      cursor: (await client.getSession(workspaceId, sessionId)).lastSequence,
      evidencePath: resolve(args.outputDir, "workbench-live-cancellation-partial.json"),
      fences: new Map(),
    };
    const controlDiagnosticsAfter = controlAudit.cursor;
    const controlPhaseStartedAt = performance.now();
    // Every Steer repetition plus the final Pause.
    const controlTotal = args.steerRepetitions + 1;
    try {
      for (let iteration = 0; iteration < args.steerRepetitions; iteration += 1) {
        const iterationStartedAt = performance.now();
        controlCancellationSamples.push(
          await proveLiveSteerCancellation({
            client,
            page,
            workspaceId,
            sessionId,
            marker,
            iteration,
            verifyReplacementCapture: iteration === 0,
            audit: controlAudit,
            sessionTimeoutMs: args.sessionTimeoutMs,
          }),
        );
        const pace = controlPaceVerdict({
          completed: iteration + 1,
          total: controlTotal,
          elapsedMs: performance.now() - controlPhaseStartedAt,
          budgetMs: args.controlBudgetMs,
        });
        progress(
          `Steer ${iteration + 1}/${args.steerRepetitions} passed in ${Math.round((performance.now() - iterationStartedAt) / 1_000)}s (replacement started ${controlCancellationSamples.at(-1)}ms after the Steer); control phase projected ${Math.round(pace.projectedMs / 60_000)} of ${Math.round(args.controlBudgetMs / 60_000)} minutes`,
        );
        if (!pace.withinBudget) throw new Error(pace.reason);
      }
      controlCancellationSamples.push(
        await proveLivePauseCancellation({
          client,
          page,
          apiUrl: args.apiUrl,
          appMutationHeaders,
          workspaceId,
          sessionId,
          marker,
          audit: controlAudit,
          sessionTimeoutMs: args.sessionTimeoutMs,
        }),
      );
    } catch (error) {
      await Promise.race([
        writeControlFailureDiagnostics({
          client,
          page,
          workspaceId,
          sessionId,
          afterSequence: controlDiagnosticsAfter,
          outputDir: args.outputDir,
          error,
        }),
        new Promise((wake) => setTimeout(wake, 30_000).unref()),
      ]);
      throw error;
    }
    // A provider that merely detaches the old terminal process can surface a
    // delayed completion after the replacement is already idle. Keep one quiet
    // window after the final repetition and audit the continuous event cursor.
    await Bun.sleep(35_000);
    await auditCancelledPredecessorEvents(client, workspaceId, sessionId, controlAudit);
    const zombieProbe = await client.terminalExec(workspaceId, sessionId, {
      command:
        "test -z \"$(find steer-stress pause-stress -maxdepth 2 -name 'zombie-*.txt' -print -quit 2>/dev/null)\"",
      cwd: "",
      timeoutMs: 20_000,
      emitStream: false,
    });
    if (zombieProbe.exitCode !== 0) {
      throw new Error("a cancelled predecessor terminal process performed a delayed write");
    }
    await auditControlFixtureCustody(client, workspaceId, sessionId, controlAudit);
    await auditCancelledPredecessorEvents(client, workspaceId, sessionId, controlAudit);
    // Stop runs after the custody audit: its own exact command is outside the
    // Steer/Pause custody window, and it proves the composer's real run control.
    const stopDiagnosticsAfter = (await client.getSession(workspaceId, sessionId)).lastSequence;
    try {
      await proveLiveComposerStop({
        client,
        page,
        workspaceId,
        sessionId,
        marker,
        sessionTimeoutMs: args.sessionTimeoutMs,
      });
    } catch (error) {
      await Promise.race([
        writeControlFailureDiagnostics({
          client,
          page,
          workspaceId,
          sessionId,
          afterSequence: stopDiagnosticsAfter,
          outputDir: args.outputDir,
          error,
        }),
        new Promise((wake) => setTimeout(wake, 30_000).unref()),
      ]);
      throw error;
    }
    const controlSummary = measurement(controlCancellationSamples);
    pass(
      checks,
      "functional.control-cancellation",
      `${args.steerRepetitions} real Modal turns with a 4,500-entry workspace were Steered and one hostile terminal turn was Paused without zombie output or late capture commits; the shutdown fence rendered whenever cancellation exceeded the immediate-feedback budget. The composer's Stop ended a live run as stopped, returned its waiting message to the composer and nothing restarted.`,
    );
    pass(
      checks,
      "performance.control-cancellation",
      `Steer replacement/Pause quiescence worst=${round(controlSummary.worst)}ms, p95=${round(controlSummary.p95)}ms across ${controlSummary.sampleCount} controls (shared hard budget ${CONTROL_CANCELLATION_WORST_MS}ms).`,
    );

    assertNoProblems(problems, false);
    const liveShot = resolve(args.outputDir, "desktop-live-workbench.png");
    const livePng = await page.locator("[data-workspace-surface]").screenshot({ path: liveShot });
    await assertScreenshotPainted(page, livePng, "live desktop workbench");
    artifacts.push(await artifact(liveShot, args.outputDir));
    return { controlCancellationSamples };
  } finally {
    await context.close();
  }
}
