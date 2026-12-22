import { type AccessContext, OpenGeniClient } from "@opengeni/sdk";
import { assertScreenshotPainted } from "@opengeni/testing/screenshot";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { chromium } from "playwright";
import {
  assertAcceptancePrincipalScopes,
  installManagedCookies,
  retryableIdempotentAcceptanceFetch,
  selectWorkspace,
} from "./workbench-live-acceptance/access";
import { assertAccessibility, assertTouchTargets } from "./workbench-live-acceptance/accessibility";
import {
  assertDedicatedCanaryEmail,
  parseLiveAcceptanceArgs,
  parseProtectedEmails,
  safePath,
  secret,
} from "./workbench-live-acceptance/args";
import {
  assertFixtureCapture,
  loadManifest,
  verifySignedFileExpiry,
  waitForCapture,
} from "./workbench-live-acceptance/capture";
import { runCaptureApiRegionalProbe } from "./workbench-live-acceptance/capture-api-probe";
import {
  CAPTURE_API_P95_MS,
  CAPTURE_USABLE_WORKBENCH_P95_MS,
} from "./workbench-live-acceptance/constants";
import { cleanupControlFixtures } from "./workbench-live-acceptance/control-fixture";
import { listAllToolOutputEvents, waitForSettled } from "./workbench-live-acceptance/events";
import { assertColdReview } from "./workbench-live-acceptance/file-tree";
import {
  assertFixtureModelPatch,
  fixturePrompt,
  fixtureSetupScript,
} from "./workbench-live-acceptance/fixture";
import {
  assertNoProblems,
  observePage,
  openChanges,
  openWorkspaceIfCollapsed,
} from "./workbench-live-acceptance/page";
import {
  type Artifact,
  type Check,
  type LiveReceipt,
  type ManagedSession,
  type Measurement,
  artifact,
  getJson,
  measurement,
  pass,
  sessionUrl,
} from "./workbench-live-acceptance/receipt";
import { isDormantSandboxLiveness, waitForCold } from "./workbench-live-acceptance/sandbox-state";
import { runLiveWorkspaceFlow } from "./workbench-live-acceptance/workspace-flow";

/** Release acceptance runs this script exactly as committed. Change it here,
 * together with the product, and keep this line unchanged. */
export const workbenchAcceptanceOwnership = "opengeni-workbench-acceptance-source-owned-v1";

async function main(): Promise<void> {
  const args = parseLiveAcceptanceArgs(process.argv.slice(2));
  const productToken = secret("OPENGENI_ACCEPTANCE_PRODUCT_TOKEN");
  const cookieHeader = secret("OPENGENI_ACCEPTANCE_SESSION_COOKIE");
  const expectedEmail = secret("OPENGENI_ACCEPTANCE_EXPECTED_EMAIL");
  const protectedEmails = parseProtectedEmails(secret("OPENGENI_ACCEPTANCE_PROTECTED_EMAILS"));
  const checks: Check[] = [];
  await mkdir(args.outputDir, { recursive: true });

  const health = await getJson<{ deploymentRevision?: unknown; ok?: unknown }>(
    new URL("/healthz", args.apiUrl),
  );
  if (health.ok !== true || health.deploymentRevision !== args.sourceSha) {
    throw new Error("deployment health does not match the exact candidate source SHA");
  }
  pass(checks, "release.exact-source", "API health is bound to the full candidate SHA.");

  const managed = await getJson<ManagedSession>(new URL("/v1/auth/get-session", args.apiUrl), {
    cookie: cookieHeader,
  });
  assertDedicatedCanaryEmail(managed.user?.email, expectedEmail, protectedEmails);
  if (typeof managed.user?.id !== "string" || !managed.user.id) {
    throw new Error("managed session did not expose a stable user id");
  }

  const [cookieAccess, tokenAccess] = await Promise.all([
    getJson<AccessContext>(new URL("/v1/access/me", args.apiUrl), { cookie: cookieHeader }),
    getJson<AccessContext>(new URL("/v1/access/me", args.apiUrl), {
      authorization: `Bearer ${productToken}`,
    }),
  ]);
  const workspaceId = selectWorkspace(args.workspaceId, cookieAccess, tokenAccess);
  assertAcceptancePrincipalScopes(cookieAccess, tokenAccess, workspaceId);
  pass(
    checks,
    "security.auth-preflight",
    "Dedicated cookie and bearer principals resolve to the same allowed workspace and account.",
  );

  const cookieClient = new OpenGeniClient({
    baseUrl: args.apiUrl,
    fetch: retryableIdempotentAcceptanceFetch,
    headers: { cookie: cookieHeader },
  });
  const marker = `OPENGENI_WORKBENCH_${args.runId.replaceAll("-", "_").toUpperCase()}`;
  const session = await cookieClient.createSession(workspaceId, {
    startMode: "realtime",
    model: args.model,
    reasoningEffort: "low",
    sandboxBackend: args.backend,
    sandbox: "new",
    // Acceptance owns its complete execution fixture and must not inherit a
    // mutable workspace-default rig with unrelated setup work.
    rigId: null,
    idempotencyKey: `workbench-acceptance:${args.environment}:${args.sourceSha}:${args.runId}`,
    metadata: {
      origin: "workbench-live-acceptance",
      acceptanceRunId: args.runId,
      acceptanceSourceSha: args.sourceSha,
    },
  });
  const setup = await cookieClient.terminalExec(workspaceId, session.id, {
    command: fixtureSetupScript(marker),
    cwd: "",
    timeoutMs: 60_000,
    emitStream: false,
  });
  if (setup.exitCode !== 0) throw new Error("harness fixture setup failed before the model turn");
  const fixtureAccepted = await cookieClient.sendMessage(workspaceId, session.id, {
    text: fixturePrompt(marker),
    controlEtag: (await cookieClient.getQueue(workspaceId, session.id)).effectiveControl
      .controlEtag,
    clientEventId: "workbench-fixture-edit:" + crypto.randomUUID(),
  });
  const settled = await waitForSettled(
    cookieClient,
    workspaceId,
    session.id,
    args.sessionTimeoutMs,
  );
  if (settled.status !== "idle") {
    throw new Error(`acceptance fixture turn ended in ${settled.status}`);
  }
  const fixtureToolOutputs = await listAllToolOutputEvents(cookieClient, workspaceId, session.id);
  assertFixtureModelPatch(fixtureToolOutputs, marker, fixtureAccepted.id);
  pass(checks, "functional.real-turn", "A real authenticated Modal turn settled successfully.");

  const captureResponse = await waitForCapture(
    cookieClient,
    workspaceId,
    session.id,
    args.sessionTimeoutMs,
  );
  const manifest = await loadManifest(captureResponse);
  assertFixtureCapture(manifest, marker);
  pass(
    checks,
    "functional.capture-content",
    "Capture exactly matches the deterministic ordinary/deep/linked repositories and staged, unstaged, untracked, deleted, renamed, executable, Unicode, symlink, ignored-residue, binary, empty, signed-size, and too-large fixtures.",
  );

  await verifySignedFileExpiry(cookieClient, workspaceId, session.id, manifest);
  pass(
    checks,
    "security.signed-url-expiry-refresh",
    "A signed captured-file URL expired, failed closed, then refreshed through the authenticated API.",
  );

  await waitForCold(cookieClient, workspaceId, session.id, args.coldTimeoutMs);
  pass(
    checks,
    "functional.real-cold-lease",
    "The real Modal lease reached a dormant cold/draining state before UI review.",
  );

  const captureApiRegionProbe = await runCaptureApiRegionalProbe(
    args.captureApiRegionProbeCommand,
    {
      schemaVersion: "opengeni/workbench-capture-api-regional-probe-request/v1",
      apiUrl: args.apiUrl,
      environment: args.environment,
      sourceSha: args.sourceSha,
      runId: args.runId,
      workspaceId,
      sessionId: session.id,
      captureRevision: manifest.revision,
      captureTurnId: manifest.turnId,
      repetitions: args.repetitions,
      region: args.captureApiRegion,
      apiImage: args.captureApiImage,
      cookieHeader,
    },
  );
  const captureApiSamples = captureApiRegionProbe.samplesMs;
  const captureApiResponse = measurement(captureApiSamples);
  if (captureApiResponse.p95 > CAPTURE_API_P95_MS) {
    throw new Error(`capture API p95 ${captureApiResponse.p95}ms exceeds ${CAPTURE_API_P95_MS}ms`);
  }

  const browser = await chromium.launch();
  const artifacts: Artifact[] = [];
  let captureUsableWorkbench: Measurement;
  let controlCancellation: Measurement;
  try {
    const navigationSamples: number[] = [];
    for (let index = 0; index < args.repetitions; index += 1) {
      const context = await browser.newContext({ viewport: { width: 1440, height: 960 } });
      await installManagedCookies(context, cookieHeader, args.webUrl, args.apiUrl);
      const page = await context.newPage();
      const problems = observePage(page);
      const started = performance.now();
      let navigationFailed = false;
      try {
        await page.goto(sessionUrl(args.webUrl, workspaceId, session.id), {
          waitUntil: "domcontentloaded",
          timeout: 45_000,
        });
        await openWorkspaceIfCollapsed(page);
        await openChanges(page);
        navigationSamples.push(performance.now() - started);
        assertNoProblems(problems, true);
      } catch (error) {
        navigationFailed = true;
        // This is the run-owned synthetic canary, never a human conversation.
        // Do not retain cookies, storage state, headers, or a network trace.
        try {
          await writeFile(
            resolve(args.outputDir, "workbench-navigation-failure.json"),
            JSON.stringify(
              {
                schemaVersion: "opengeni/workbench-navigation-failure/v1",
                sampleIndex: index,
                elapsedMs: performance.now() - started,
                path: safePath(page.url()),
                error: error instanceof Error ? error.message : String(error),
                problems,
              },
              null,
              2,
            ) + "\n",
          );
        } catch {
          console.error("Could not retain workbench navigation failure metadata.");
        }
        try {
          await page.screenshot({
            path: resolve(args.outputDir, "workbench-navigation-failure.png"),
            fullPage: true,
            timeout: 5_000,
          });
        } catch {
          console.error("Could not retain workbench navigation failure screenshot.");
        }
        throw error;
      } finally {
        await context.close().catch((error: unknown) => {
          if (!navigationFailed) throw error;
          console.error("Could not close the failed workbench navigation context.");
        });
      }
    }
    captureUsableWorkbench = measurement(navigationSamples);
    if (captureUsableWorkbench.p95 > CAPTURE_USABLE_WORKBENCH_P95_MS) {
      throw new Error(
        `capture-backed usable workbench p95 ${captureUsableWorkbench.p95}ms exceeds ${CAPTURE_USABLE_WORKBENCH_P95_MS}ms`,
      );
    }

    for (const device of [
      { name: "desktop", width: 1440, height: 960, mobile: false },
      { name: "mobile", width: 390, height: 844, mobile: true },
    ]) {
      const context = await browser.newContext({
        viewport: { width: device.width, height: device.height },
        isMobile: device.mobile,
        hasTouch: device.mobile,
      });
      await installManagedCookies(context, cookieHeader, args.webUrl, args.apiUrl);
      const page = await context.newPage();
      const problems = observePage(page);
      await page.goto(sessionUrl(args.webUrl, workspaceId, session.id), {
        waitUntil: "domcontentloaded",
        timeout: 45_000,
      });
      await openWorkspaceIfCollapsed(page);
      await assertColdReview(page, marker);
      await assertAccessibility(page);
      await assertTouchTargets(page, device.mobile);
      const filesScreenshot = resolve(args.outputDir, `${device.name}-cold-files.png`);
      const filesPng = await page
        .locator("[data-workspace-surface]")
        .screenshot({ path: filesScreenshot });
      await assertScreenshotPainted(page, filesPng, `${device.name} cold Files`);
      artifacts.push(await artifact(filesScreenshot, args.outputDir));

      await openChanges(page);
      await assertAccessibility(page);
      await assertTouchTargets(page, device.mobile);
      assertNoProblems(problems, true);
      const screenshot = resolve(args.outputDir, `${device.name}-cold-changes.png`);
      const changesPng = await page
        .locator("[data-workspace-surface]")
        .screenshot({ path: screenshot });
      await assertScreenshotPainted(page, changesPng, `${device.name} cold Changes`);
      artifacts.push(await artifact(screenshot, args.outputDir));
      await context.close();
    }

    const afterPassiveBrowser = await cookieClient.getStreamCapabilities(workspaceId, session.id);
    if (!isDormantSandboxLiveness(afterPassiveBrowser.liveness)) {
      throw new Error("passive browser acceptance unexpectedly warmed the sandbox");
    }
    pass(
      checks,
      "functional.capture-cold-zero-channel-a",
      "Fresh desktop/mobile browsers rendered capture-backed Changes and Files with zero Channel-A requests and left the lease dormant.",
    );

    const liveFlow = await runLiveWorkspaceFlow({
      browser,
      cookieHeader,
      client: cookieClient,
      args,
      workspaceId,
      sessionId: session.id,
      marker,
      checks,
      artifacts,
    });
    controlCancellation = measurement(liveFlow.controlCancellationSamples);
    await cleanupControlFixtures(cookieClient, workspaceId, session.id);
  } finally {
    await browser.close();
  }
  pass(checks, "accessibility.automated", "Desktop and mobile live surfaces pass axe WCAG 2.2 AA.");
  pass(checks, "accessibility.touch-targets", "All visible mobile controls are at least 44px.");

  const receipt: LiveReceipt = {
    schemaVersion: "opengeni/workbench-live-acceptance/v1",
    generatedAt: new Date().toISOString(),
    environment: args.environment,
    sourceSha: args.sourceSha,
    runId: args.runId,
    deployment: {
      apiOrigin: new URL(args.apiUrl).origin,
      webOrigin: new URL(args.webUrl).origin,
      deploymentRevision: args.sourceSha,
    },
    workspaceId,
    sessionId: session.id,
    captureRevision: manifest.revision,
    captureStats: manifest.stats,
    captureApiRegionProbe: {
      schemaVersion: captureApiRegionProbe.schemaVersion,
      apiOrigin: captureApiRegionProbe.apiOrigin,
      environment: captureApiRegionProbe.environment,
      sourceSha: captureApiRegionProbe.sourceSha,
      runId: captureApiRegionProbe.runId,
      captureTurnId: captureApiRegionProbe.captureTurnId,
      sampleCount: captureApiRegionProbe.sampleCount,
      region: captureApiRegionProbe.region,
      apiImage: captureApiRegionProbe.apiImage,
      decodedBytes: captureApiRegionProbe.decodedBytes,
      contentEncoding: captureApiRegionProbe.contentEncoding,
    },
    checks,
    measurements: { captureApiResponse, captureUsableWorkbench, controlCancellation },
    artifacts,
    knownDefects: [],
    failures: [],
  };
  const receiptPath = resolve(args.outputDir, "workbench-live-receipt.json");
  await writeFile(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`, { mode: 0o600 });
  const receiptArtifact = await artifact(receiptPath, args.outputDir);
  process.stdout.write(
    `${JSON.stringify({ status: "passed", receipt: receiptPath, sha256: receiptArtifact.sha256 })}\n`,
  );
}

if (import.meta.main) await main();
