import { InteractionControllerError } from "@opengeni/interaction";
import { realpath } from "node:fs/promises";
import { join } from "node:path";
import {
  type AttachedBrowserBridgeConnector,
  connectAttachedBrowserBridge,
} from "../attached-cdp/bridge";
import { createAttachedChromeDriver, createAttachedChromeTransport } from "../attached-cdp/launch";
import { AttachedTabLedgerRecorder } from "../attached-tab-ledger";
import { CdpConnection } from "../cdp";
import { AgentBrowserDriver } from "../cdp-driver";
import { ExternalProviderCdpRunner } from "../external-provider-runner";
import { type VerifiedHeadlessShell, selectManagedChromiumExecutable } from "../headless-shell";
import type { ResolvedLightpandaBinary } from "../lightpanda-binary";
import { LightpandaRunner } from "../lightpanda-runner";
import { AgentBrowserCommandError } from "../runner/types";
import { ManagedBrowserRunner } from "../runner";
import { BROWSER_WINDOW_PARK_IDLE_MS } from "../window-parking";
import { unavailable as workingRuntimeUnavailable } from "../working-runtime-journal";
import type { BrowserSupervisorDriver, BrowserSupervisorDriverContext } from "./types";

/** The program a managed Chromium launch executes for this driver context.
 *
 * A recovered working runtime records its browser's process image (the
 * resolved `/proc/<pid>/exe`) only as ownership evidence. That image is not a
 * launcher: distribution wrappers (NixOS, Debian and Google Chrome's own
 * script) prepare the sandbox helper, flags and environment and then exec it,
 * and a Chromium started from its bare image can abort before DevTools starts.
 * A relaunch after the recorded browser exited therefore uses the same
 * launcher as every other launch of this profile, and reattaching a live
 * browser launches nothing. The record decides only whether this exact
 * directory may be reattached or relaunched. Undefined selects the platform
 * default launcher. */
export async function managedChromiumLaunchExecutable(
  context: Pick<
    BrowserSupervisorDriverContext,
    | "headed"
    | "profileDirectory"
    | "restoredProfile"
    | "browserExecutablePath"
    | "recoverOwnedProcess"
    | "allowOwnedProcessLaunch"
  >,
  headlessShell?: VerifiedHeadlessShell,
): Promise<{ browserExecutablePath: string | undefined; useHeadlessShell: boolean }> {
  const browserExecutablePath = await selectManagedChromiumExecutable({
    headed: context.headed,
    profileDirectory: context.profileDirectory,
    restoredProfile: context.restoredProfile,
    ...(context.browserExecutablePath
      ? { browserExecutablePath: context.browserExecutablePath }
      : {}),
    ...(headlessShell ? { headlessShell } : {}),
  });
  // Without directory launch permission only a verified headless shell, whose
  // daemon lineage is proven before reattaching, may recover.
  if (
    context.recoverOwnedProcess &&
    context.allowOwnedProcessLaunch !== true &&
    (!headlessShell ||
      (await realpath(headlessShell.path)) !== context.recoverOwnedProcess.executablePath)
  ) {
    throw workingRuntimeUnavailable();
  }
  return {
    browserExecutablePath,
    useHeadlessShell: headlessShell !== undefined && browserExecutablePath === headlessShell.path,
  };
}

export async function createBrowserDriver(
  context: BrowserSupervisorDriverContext,
  lightpandaBinary?: () => Promise<ResolvedLightpandaBinary>,
  headlessShell?: VerifiedHeadlessShell,
  networkIsolation = true,
  connectAttachedBridge: AttachedBrowserBridgeConnector = connectAttachedBrowserBridge,
): Promise<BrowserSupervisorDriver> {
  if (context.transport.kind === "attached_chrome") {
    const transport = context.transport;
    // The session's tabs and attachments in the person's browser outlive
    // this runtime; a later runtime of the session, or a later controller
    // after a crash, continues from this record.
    const ledger = AttachedTabLedgerRecorder.open(context.sessionDirectory, {
      browserSessionId: context.browserSessionId,
      deviceId: transport.deviceId,
      connectionGeneration: transport.connectionGeneration,
      ...(transport.authorityFile ? { authorityFile: transport.authorityFile } : {}),
    });
    let attached: Awaited<ReturnType<typeof createAttachedChromeTransport>>;
    try {
      attached = await createAttachedChromeTransport({
        deviceId: transport.deviceId,
        connectionGeneration: transport.connectionGeneration,
        browserName: transport.browserName,
        browserVersion: transport.browserVersion,
        ...(transport.authorityFile ? { authorityFile: transport.authorityFile } : {}),
        connectBridge: connectAttachedBridge,
        inheritedAttachments: ledger.inheritedAttachments,
        onAttachmentsChange: (tabs) => ledger.attachmentsChanged(tabs),
      });
    } catch (error) {
      ledger.abandon();
      throw error;
    }
    const connection = attached.connection;
    return createAttachedChromeDriver(
      context,
      attached,
      context.resolveWorkspaceFiles,
      context.downloadEvents,
      {
        previous: ledger.previous,
        onChange: (tabs) => ledger.tabsChanged(tabs),
        onClosed: (tabsSettled) => ledger.closed(tabsSettled, connection.leftoverAttachments()),
      },
    );
  }
  if (context.transport.kind === "managed" && context.transport.engine === "lightpanda") {
    if (!lightpandaBinary) {
      throw new InteractionControllerError(
        "resource_unavailable",
        "Lightpanda is not installed on this browser placement",
      );
    }
    const runner = await LightpandaRunner.create({
      binary: await lightpandaBinary(),
      sessionDirectory: join(context.sessionDirectory, "lightpanda"),
    });
    return new AgentBrowserDriver({
      browserSessionId: context.browserSessionId,
      controllerGeneration: context.controllerGeneration,
      runner,
      engine: "lightpanda",
      targetLifecycle: "cdp",
      tabControl: false,
      frameStreaming: false,
      permissionControl: false,
      resolveWorkspaceFiles: context.resolveWorkspaceFiles,
    });
  }
  if (context.transport.kind === "external_provider") {
    const managedRoute = context.networkRoute?.providerRoute;
    const runner = new ExternalProviderCdpRunner({
      providerId: context.transport.providerId,
      apiKey: context.transport.authority.apiKey,
      ...(context.transport.authority.endpoint
        ? { endpoint: context.transport.authority.endpoint }
        : {}),
      headed: context.headed,
      ...(context.transport.timeoutSeconds
        ? { timeoutSeconds: context.transport.timeoutSeconds }
        : {}),
      ...(context.transport.stealth === undefined ? {} : { stealth: context.transport.stealth }),
      ...(managedRoute ? { route: managedRoute } : {}),
    });
    return new AgentBrowserDriver({
      browserSessionId: context.browserSessionId,
      controllerGeneration: context.controllerGeneration,
      runner,
      connect: async (endpoint) => await CdpConnection.connect(endpoint, { allowRemote: true }),
      targetLifecycle: "cdp",
      focusEmulation: true,
      ...(context.passkeys ? { passkeys: context.passkeys } : {}),
    });
  }
  const route = context.networkRoute;
  const launchArguments: string[] = [];
  if (route?.consistency.locale) {
    launchArguments.push(`--lang=${route.consistency.locale}`);
  }
  if (route?.consistency.webRtc !== "default") {
    launchArguments.push("--force-webrtc-ip-handling-policy=disable_non_proxied_udp");
  }
  // A linked headed browser is also a native ComputerSession application.
  // Chromium otherwise exposes only its outer window to Linux AT-SPI, making
  // background semantic interaction with the page impossible.
  if (context.linkedComputer) {
    launchArguments.push("--force-renderer-accessibility=complete");
  }
  const { browserExecutablePath, useHeadlessShell } = await managedChromiumLaunchExecutable(
    context,
    headlessShell,
  );
  if (context.headlessSessionCookies && !useHeadlessShell) {
    throw new Error("Headless cookie state requires its matching verified profile launcher");
  }
  // A managed browser on macOS runs on the person's own desktop. A window
  // would appear in front of them, take focus and intercept their typing;
  // the agent and the person's live view work through CDP, so it stays
  // offscreen. A linked ComputerSession drives the native window itself.
  // A Linux host without a graphical display (a server, or an agent running
  // outside the desktop session) cannot open a window at all: windowed Chrome
  // would exit before DevTools starts. There a headed browser is offscreen too.
  const offscreen =
    context.headed &&
    !context.linkedComputer &&
    (process.platform === "darwin" || (process.platform === "linux" && !linuxGraphicalDisplay()));
  const runner = await ManagedBrowserRunner.create({
    profileDirectory: context.profileDirectory,
    headed: context.headed,
    ...(networkIsolation ? {} : { networkIsolation: false }),
    ...(offscreen ? { offscreen: true } : {}),
    ...(route?.kind === "proxy" && route.proxyUrl ? { proxyUrl: route.proxyUrl } : {}),
    ...(launchArguments.length > 0 ? { launchArguments } : {}),
    ...(route?.consistency.timezone ? { timezone: route.consistency.timezone } : {}),
    ...(browserExecutablePath ? { browserExecutablePath } : {}),
    ...(context.recoverOwnedProcess
      ? {
          recoverOwnedProcess: context.recoverOwnedProcess,
          allowOwnedProcessLaunch: context.allowOwnedProcessLaunch,
        }
      : {}),
    ...(context.launchEnvironment ? { environment: context.launchEnvironment } : {}),
  }).catch((error: unknown) => {
    // Recovery proves the previous browser's state before reattaching or
    // relaunching. A proof that cannot be completed is a definite refusal
    // with the browser's state preserved, not an internal failure.
    if (
      context.recoverOwnedProcess &&
      error instanceof AgentBrowserCommandError &&
      error.code === "process_failed"
    )
      throw workingRuntimeUnavailable("process_state_unknown");
    throw error;
  });
  return new AgentBrowserDriver({
    browserSessionId: context.browserSessionId,
    controllerGeneration: context.controllerGeneration,
    runner,
    ...(useHeadlessShell
      ? {
          preserveHeadlessSessionCookies: true,
          ...(context.headlessSessionCookies
            ? { headlessSessionCookies: context.headlessSessionCookies }
            : {}),
        }
      : {}),
    focusEmulation: true,
    // Linux has no window occlusion tracking: every window of a windowed
    // browser counts as visible and its animated pages render continuously.
    // Park idle windows so browsers nobody is using stop drawing frames. A
    // linked ComputerSession works on the native window itself, so it stays.
    ...(process.platform === "linux" && context.headed && !offscreen && !context.linkedComputer
      ? { parkIdleWindowsAfterMs: BROWSER_WINDOW_PARK_IDLE_MS }
      : {}),
    // Headless and offscreen Chrome on this machine launch with an ordinary
    // User-Agent switch, which empties their high-entropy Client Hints.
    ...((process.platform === "darwin" || process.platform === "linux") &&
    (!context.headed || offscreen)
      ? { completeClientHints: true }
      : {}),
    ...(useHeadlessShell ? { userAgentMetadataSource: "intercepted_local" as const } : {}),
    downloadDirectory: context.downloadDirectory,
    ...(context.downloadEvents ? { downloadEvents: context.downloadEvents } : {}),
    resolveWorkspaceFiles: context.resolveWorkspaceFiles,
    ...(context.passkeys ? { passkeys: context.passkeys } : {}),
    ...(route
      ? {
          emulation: {
            locale: route.consistency.locale,
            timezone: route.consistency.timezone,
            geolocation: route.consistency.geolocation,
          },
        }
      : {}),
  });
}

/** Whether this host offers a graphical display a browser window could open
 * on. A browser launch environment exists only for a linked ComputerSession,
 * which always brings its own display. */
export function linuxGraphicalDisplay(environment: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(environment.DISPLAY || environment.WAYLAND_DISPLAY);
}
