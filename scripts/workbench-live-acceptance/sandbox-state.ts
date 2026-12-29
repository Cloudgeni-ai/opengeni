import type { OpenGeniClient } from "@opengeni/sdk";
import type { Locator, Page } from "playwright";
import {
  INTERACTIVE_TERMINAL_SELECTOR,
  SANDBOX_FILES_VIEWER_SELECTOR,
  TERMINAL_SELECTOR,
} from "./constants";

export async function waitForSandboxLiveness(
  client: Pick<OpenGeniClient, "getStreamCapabilities">,
  workspaceId: string,
  sessionId: string,
  accepted: ReadonlySet<string>,
  timeoutMs: number,
  pollIntervalMs = 2_000,
  requestTimeoutMs = 10_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastTransportError: string | undefined;
  while (Date.now() < deadline) {
    const remainingMs = deadline - Date.now();
    try {
      const capabilities = await client.getStreamCapabilities(workspaceId, sessionId, {
        signal: AbortSignal.timeout(Math.max(1, Math.min(requestTimeoutMs, remainingMs))),
      });
      lastTransportError = undefined;
      if (accepted.has(capabilities.liveness)) return;
    } catch (error) {
      lastTransportError =
        error instanceof Error ? `${error.name}: ${error.message}` : String(error);
    }
    const sleepMs = Math.min(pollIntervalMs, Math.max(0, deadline - Date.now()));
    if (sleepMs > 0) await Bun.sleep(sleepMs);
  }
  throw new Error(
    `sandbox did not reach ${[...accepted].join("/")} before timeout` +
      (lastTransportError ? ` (last transport error: ${lastTransportError})` : ""),
  );
}

export function isDormantSandboxLiveness(liveness: string): boolean {
  return liveness === "cold" || liveness === "draining";
}

export async function waitForCold(
  client: Pick<OpenGeniClient, "getStreamCapabilities">,
  workspaceId: string,
  sessionId: string,
  timeoutMs: number,
  pollIntervalMs = 2_000,
  requestTimeoutMs = 10_000,
): Promise<void> {
  await waitForSandboxLiveness(
    client,
    workspaceId,
    sessionId,
    new Set(["cold", "draining"]),
    timeoutMs,
    pollIntervalMs,
    requestTimeoutMs,
  );
}

export async function waitForWarm(
  client: Pick<OpenGeniClient, "getStreamCapabilities">,
  workspaceId: string,
  sessionId: string,
  timeoutMs = 90_000,
  pollIntervalMs = 1_000,
  requestTimeoutMs = 10_000,
): Promise<void> {
  await waitForSandboxLiveness(
    client,
    workspaceId,
    sessionId,
    new Set(["warm"]),
    timeoutMs,
    pollIntervalMs,
    requestTimeoutMs,
  );
}

export async function waitForInteractiveTerminal(
  page: Pick<Page, "locator">,
  timeoutMs = 90_000,
): Promise<Locator> {
  const terminal = page.locator(TERMINAL_SELECTOR);
  await terminal.waitFor({ state: "visible", timeout: timeoutMs });
  await terminal.click();
  const interactiveTerminal = page.locator(INTERACTIVE_TERMINAL_SELECTOR);
  await interactiveTerminal.waitFor({ state: "visible", timeout: timeoutMs });
  const input = interactiveTerminal.locator(".xterm-helper-textarea");
  await input.waitFor({ state: "attached", timeout: timeoutMs });
  return input;
}

export type TerminalOutputProbe = {
  expect: (marker: string, action: () => Promise<void>, timeoutMs?: number) => Promise<void>;
};

/**
 * Observe the exact PTY bytes delivered to the browser without depending on an
 * xterm renderer's DOM shape. WebGL and canvas render cells without
 * `.xterm-rows`; the DOM renderer happens to expose that private element, but it
 * is not a transport or execution receipt.
 */
export function createTerminalOutputProbe(page: Pick<Page, "on">): TerminalOutputProbe {
  const tails = new Map<object, string>();
  let pending:
    | {
        marker: string;
        resolve: () => void;
        reject: (error: Error) => void;
        timer: ReturnType<typeof setTimeout>;
      }
    | undefined;

  page.on("websocket", (socket) => {
    tails.set(socket, "");
    socket.on("framereceived", ({ payload }) => {
      const chunk = typeof payload === "string" ? payload : payload.toString("utf8");
      const tail = `${tails.get(socket) ?? ""}${chunk}`.slice(-8_192);
      tails.set(socket, tail);
      if (!pending || !tail.includes(pending.marker)) return;
      const observed = pending;
      pending = undefined;
      clearTimeout(observed.timer);
      observed.resolve();
    });
  });

  return {
    async expect(marker, action, timeoutMs = 30_000) {
      if (!marker) throw new Error("terminal output marker must not be empty");
      if (pending) throw new Error("terminal output probe already has a pending observation");
      for (const socket of tails.keys()) tails.set(socket, "");

      let resolveOutput!: () => void;
      let rejectOutput!: (error: Error) => void;
      const output = new Promise<void>((resolvePromise, reject) => {
        resolveOutput = resolvePromise;
        rejectOutput = reject;
      });
      const timer = setTimeout(() => {
        const current = pending;
        pending = undefined;
        current?.reject(new Error(`terminal output marker was not received within ${timeoutMs}ms`));
      }, timeoutMs);
      const observation = { marker, resolve: resolveOutput, reject: rejectOutput, timer };
      pending = observation;
      try {
        await Promise.all([action(), output]);
      } finally {
        if (pending === observation) {
          pending = undefined;
          clearTimeout(timer);
        }
      }
    },
  };
}

export function terminalOutputCommand(marker: string): string {
  if (!/^[A-Z0-9_]+$/.test(marker)) {
    throw new Error("terminal output marker is outside the deterministic acceptance alphabet");
  }
  const encoded = Buffer.from(`${marker}\n`, "utf8").toString("base64");
  const command = `printf '%s' '${encoded}' | base64 -d`;
  if (command.includes(marker)) {
    throw new Error("terminal output marker encoding is not echo-safe");
  }
  return command;
}

export async function waitForSandboxFileViewerText(
  page: Page,
  selectedPath: string,
  text: string,
  timeoutMs: number,
): Promise<void> {
  const viewer = page.locator(SANDBOX_FILES_VIEWER_SELECTOR);
  const selectedFile = viewer
    .locator("[data-opengeni-selected-file]")
    .filter({ hasText: selectedPath });
  await selectedFile.waitFor({ state: "visible", timeout: timeoutMs });
  const observedPath = (await selectedFile.textContent())?.trim();
  if (observedPath !== selectedPath) {
    throw new Error(
      `file viewer selected path mismatch: expected ${JSON.stringify(selectedPath)}, received ${JSON.stringify(observedPath)}`,
    );
  }
  await viewer
    .getByText(text, { exact: false })
    .first()
    .waitFor({ state: "visible", timeout: timeoutMs });
}
