import { describe, expect, setSystemTime, test } from "bun:test";
import { randomUUID } from "node:crypto";
import {
  browserDownloadSaveProgressMessage,
  type BrowserDownload,
  type BrowserDownloadSaveProgress,
  type BrowserDownloadSaveResponse,
  type Permission,
} from "@opengeni/contracts";
import { OpenGeniApiError, type InteractionTransport } from "@opengeni/sdk";
import { createInteractionAttemptToolDefinitions } from "../src/interaction-tools";

const workspaceId = randomUUID();
const sessionId = randomUUID();
const browserSessionId = randomUUID();
const downloadId = randomUUID();
const operationId = randomUUID();
const download: BrowserDownload = {
  id: downloadId,
  browserSessionId,
  controllerGeneration: "controller-1",
  targetId: "tab-1",
  filename: "synthetic.csv",
  status: "completed",
  receivedBytes: 12,
  totalBytes: 12,
  sha256: "a".repeat(64),
  version: 2,
  startedAt: "2026-08-10T12:00:00.000Z",
  settledAt: "2026-08-10T12:00:01.000Z",
  failureCode: null,
};
const listing = { browserSessionId, controllerGeneration: "controller-1", downloads: [download] };
const context = { operationId, caller: { kind: "model" as const, subjectId: "model:test" } };
const saveInput = { browserSessionId, downloadId, destinationPath: "exports/synthetic.csv" };
const saved = {
  download,
  destinationPath: saveInput.destinationPath,
  fileId: randomUUID(),
  operationId,
  replayed: false,
};

function definitions(
  transport: Partial<InteractionTransport> & {
    saveBrowserDownloadStep?: (
      ...args: unknown[]
    ) => Promise<BrowserDownloadSaveResponse | BrowserDownloadSaveProgress>;
  } = {},
  permissions: Permission[] = ["sessions:read", "sessions:control", "files:upload"],
) {
  return createInteractionAttemptToolDefinitions({
    transport: transport as InteractionTransport,
    workspaceId,
    sessionId,
    selectedTools: ["browser_downloads", "browser_download_save"],
    permissions,
  });
}

describe("browser download attempt tools", () => {
  test("requires both save permissions without restricting read-only discovery", () => {
    for (const permissions of [[], ["sessions:control"], ["files:upload"]] as Permission[][]) {
      expect(definitions({}, permissions)).toHaveLength(0);
    }
    expect(
      definitions({}, ["sessions:read", "sessions:control"]).map((tool) => tool.identity.toolName),
    ).toEqual(["browser_downloads"]);
    expect(definitions().map((tool) => tool.identity.toolName)).toEqual([
      "browser_downloads",
      "browser_download_save",
    ]);
    expect(
      definitions({}, ["sessions:control", "files:upload"]).map((tool) => tool.identity.toolName),
    ).toEqual(["browser_download_save"]);
    expect(definitions()[0]!.annotations?.readOnlyHint).toBe(true);
    expect(definitions()[1]!.annotations?.readOnlyHint).toBe(false);
  });

  test("routes the exact resource and reuses the journaled save operation id", async () => {
    const calls: unknown[] = [];
    let saves = 0;
    const [read, save] = definitions({
      listBrowserDownloads: async (...args) => {
        calls.push(args);
        return listing;
      },
      getBrowserDownload: async (...args) => {
        calls.push(args);
        return download;
      },
      saveBrowserDownload: async (...args) => {
        calls.push(args);
        return { ...saved, replayed: saves++ > 0 };
      },
    });
    expect((await read!.execute({ browserSessionId }, context)).structuredContent).toEqual(listing);
    expect(
      (await read!.execute({ browserSessionId, operation: "get", downloadId }, context))
        .structuredContent,
    ).toEqual(download);
    expect((await save!.execute(saveInput, context)).structuredContent).toEqual(saved);
    expect((await save!.execute(saveInput, context)).structuredContent).toEqual({
      ...saved,
      replayed: true,
    });
    const request = { operationId, destinationPath: saveInput.destinationPath, overwrite: false };
    expect(calls).toEqual([
      [workspaceId, browserSessionId],
      [workspaceId, browserSessionId, downloadId],
      [workspaceId, browserSessionId, downloadId, request],
      [workspaceId, browserSessionId, downloadId, request],
    ]);
  });

  test("rejects invalid resource queries and non-relative destinations before dispatch", async () => {
    let calls = 0;
    const unexpected = async () => {
      calls++;
      throw new Error("Unexpected dispatch");
    };
    const [read, save] = definitions({
      listBrowserDownloads: unexpected,
      getBrowserDownload: unexpected,
      saveBrowserDownload: unexpected,
    });
    for (const args of [
      { browserSessionId, operation: "get" },
      { browserSessionId, operation: "list", downloadId },
    ]) {
      expect(await read!.execute(args, context)).toMatchObject({
        isError: true,
        structuredContent: { error: { code: "invalid_arguments" } },
      });
    }
    for (const destinationPath of [
      "../export.csv",
      "/workspace/export.csv",
      "exports/../export.csv",
    ]) {
      expect(await save!.execute({ ...saveInput, destinationPath }, context)).toMatchObject({
        isError: true,
        structuredContent: { error: { code: "invalid_arguments" } },
      });
    }
    expect(calls).toBe(0);
  });

  test("rejects another session, controller, download or save operation binding", async () => {
    for (const response of [
      { ...listing, browserSessionId: randomUUID() },
      { ...listing, downloads: [{ ...download, browserSessionId: randomUUID() }] },
    ]) {
      const [read] = definitions({ listBrowserDownloads: async () => response });
      await expect(read!.execute({ browserSessionId }, context)).rejects.toThrow(
        "another session binding",
      );
    }
    // Downloads kept from before a suspension keep the generation that
    // fetched them and stay listed after the browser resumed.
    const [kept] = definitions({
      listBrowserDownloads: async () => ({
        ...listing,
        controllerGeneration: "resumed-controller",
      }),
    });
    expect(await kept!.execute({ browserSessionId }, context)).not.toMatchObject({ isError: true });
    const [read] = definitions({
      getBrowserDownload: async () => ({ ...download, id: randomUUID() }),
    });
    await expect(
      read!.execute({ browserSessionId, operation: "get", downloadId }, context),
    ).rejects.toThrow("another resource");
    for (const response of [
      { ...saved, operationId: randomUUID() },
      { ...saved, download: { ...download, browserSessionId: randomUUID() } },
      { ...saved, destinationPath: "other.csv" },
    ]) {
      const [, save] = definitions({ saveBrowserDownload: async () => response });
      await expect(save!.execute(saveInput, context)).rejects.toThrow("another operation binding");
    }
  });

  test("preserves definite unsupported and stale-controller refusals", async () => {
    for (const code of ["unsupported", "browser_controller_authority_changed"]) {
      const refusal = async () => {
        throw new OpenGeniApiError(422, "Browser download is unavailable", {
          code,
          retryable: false,
          outcomeUnknown: false,
        });
      };
      const [read, save] = definitions({
        listBrowserDownloads: refusal,
        saveBrowserDownload: refusal,
      });
      for (const [tool, args] of [
        [read!, { browserSessionId }],
        [save!, saveInput],
      ] as const) {
        expect(await tool.execute(args, context)).toMatchObject({
          isError: true,
          structuredContent: { error: { code, retryable: false } },
        });
      }
    }
  });

  test("does not convert uncertain save outcomes into a retryable result", async () => {
    const error = new OpenGeniApiError(503, "Save outcome unknown", { outcomeUnknown: true });
    const [, save] = definitions({
      saveBrowserDownload: async () => {
        throw error;
      },
    });
    await expect(save!.execute(saveInput, context)).rejects.toBe(error);
  });

  describe("in bounded steps", () => {
    const progress = (
      operation: string,
      extra: Partial<BrowserDownloadSaveProgress> = {},
    ): BrowserDownloadSaveProgress => ({
      state: "uploading",
      operationId: operation,
      downloadId,
      retryAfterMs: 1,
      ...extra,
    });

    test("joins a save already running for the same arguments and returns its receipt", async () => {
      const running = randomUUID();
      const calls: unknown[][] = [];
      const steps = [
        progress(running, { state: "importing", transferredBytes: 4, sizeBytes: 12 }),
        { ...saved, operationId: running },
      ];
      const [, save] = definitions({
        saveBrowserDownload: async () => {
          throw new Error("the tool must not wait for the whole save");
        },
        saveBrowserDownloadStep: async (...args) => {
          calls.push(args);
          return steps.shift()!;
        },
      });
      expect((await save!.execute(saveInput, context)).structuredContent).toEqual({
        ...saved,
        operationId: running,
      });
      const request = { destinationPath: saveInput.destinationPath, overwrite: false };
      expect(calls).toEqual([
        [
          workspaceId,
          browserSessionId,
          downloadId,
          { operationId, ...request },
          { joinRunning: true, waitMs: 90_000, signal: expect.any(AbortSignal) },
        ],
        [
          workspaceId,
          browserSessionId,
          downloadId,
          { operationId: running, ...request },
          { joinRunning: true, waitMs: 90_000, signal: expect.any(AbortSignal) },
        ],
      ]);
    });

    test("returns the save's progress and what to do once its wait is over", async () => {
      let calls = 0;
      const [, save] = definitions({
        saveBrowserDownloadStep: async () => {
          calls++;
          // The save is still moving when the tool's wait runs out.
          setSystemTime(new Date(Date.now() + 10 * 60_000));
          return progress(operationId, { transferredBytes: 5, sizeBytes: 12 });
        },
      });
      try {
        const result = await save!.execute(saveInput, context);
        expect(result.isError).toBeFalsy();
        expect(result.structuredContent).toEqual({
          state: "uploading",
          operationId,
          downloadId,
          transferredBytes: 5,
          sizeBytes: 12,
          message: browserDownloadSaveProgressMessage({
            state: "uploading",
            transferredBytes: 5,
            sizeBytes: 12,
          }),
        });
        expect(calls).toBe(1);
      } finally {
        setSystemTime();
      }
      expect(
        browserDownloadSaveProgressMessage({
          state: "uploading",
          transferredBytes: 5,
          sizeBytes: 12,
        }),
      ).toBe(
        "The download is still uploading from the browser to storage (5 of 12 bytes so far). Call browser_download_save again with the same arguments: while the save runs, that call joins it instead of starting another.",
      );
      expect(browserDownloadSaveProgressMessage({ state: "importing" })).toBe(
        "The download is still being written into the workspace. Call browser_download_save again with the same arguments: while the save runs, that call joins it instead of starting another.",
      );
    });

    test("asks each step to wait only as long as the time left allows", async () => {
      const waits: number[] = [];
      const steps = [
        () => {
          // A long first step: 100 of the tool's 150 seconds are gone.
          setSystemTime(new Date(Date.now() + 100_000));
          return progress(operationId, { transferredBytes: 5, sizeBytes: 12 });
        },
        () => saved,
      ];
      const [, save] = definitions({
        saveBrowserDownloadStep: async (...args) => {
          waits.push((args[4] as { waitMs: number }).waitMs);
          return steps.shift()!();
        },
      });
      try {
        expect((await save!.execute(saveInput, context)).structuredContent).toEqual(saved);
      } finally {
        setSystemTime();
      }
      expect(waits[0]).toBe(90_000);
      // About 50 seconds were left: the step waits that less its margin.
      expect(waits[1]).toBeGreaterThan(28_000);
      expect(waits[1]).toBeLessThanOrEqual(30_000);
    });

    test("starts no step without time to spare, and abandons one that overruns at its bound", async () => {
      // 136 seconds gone after the first step: too little left for another.
      let calls = 0;
      const [, late] = definitions({
        saveBrowserDownloadStep: async () => {
          calls++;
          setSystemTime(new Date(Date.now() + 136_000));
          return progress(operationId, { state: "importing", transferredBytes: 3 });
        },
      });
      try {
        expect((await late!.execute(saveInput, context)).structuredContent).toEqual({
          state: "importing",
          operationId,
          downloadId,
          transferredBytes: 3,
          message: browserDownloadSaveProgressMessage({ state: "importing", transferredBytes: 3 }),
        });
        expect(calls).toBe(1);
      } finally {
        setSystemTime();
      }

      // 129.5 seconds gone: one more step may start, and it never answers.
      // The tool returns at its bound with the progress it last saw.
      const steps = [
        async () => {
          setSystemTime(new Date(Date.now() + 129_500));
          return progress(operationId, { transferredBytes: 7, sizeBytes: 12 });
        },
        async (signal: AbortSignal) =>
          await new Promise<never>((_resolve, reject) => {
            signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
          }),
      ];
      const [, hung] = definitions({
        saveBrowserDownloadStep: async (...args) =>
          await steps.shift()!((args[4] as { signal: AbortSignal }).signal),
      });
      const started = performance.now();
      try {
        expect((await hung!.execute(saveInput, context)).structuredContent).toEqual({
          state: "uploading",
          operationId,
          downloadId,
          transferredBytes: 7,
          sizeBytes: 12,
          message: browserDownloadSaveProgressMessage({
            state: "uploading",
            transferredBytes: 7,
            sizeBytes: 12,
          }),
        });
      } finally {
        setSystemTime();
      }
      // The 20.5 seconds that were left, not the step's own length.
      expect(performance.now() - started).toBeLessThan(25_000);
    }, 40_000);

    test("names the size only while it is known, and the leg only once a step answered", () => {
      expect(browserDownloadSaveProgressMessage({ state: "uploading", transferredBytes: 0 })).toBe(
        "The download is still uploading from the browser to storage (0 bytes so far). Call browser_download_save again with the same arguments: while the save runs, that call joins it instead of starting another.",
      );
      expect(
        browserDownloadSaveProgressMessage({
          state: "importing",
          transferredBytes: 0,
          sizeBytes: 0,
        }),
      ).toBe(
        "The download is still being written into the workspace (0 bytes so far). Call browser_download_save again with the same arguments: while the save runs, that call joins it instead of starting another.",
      );
      expect(browserDownloadSaveProgressMessage({})).toBe(
        "The download is still being saved into the workspace. Call browser_download_save again with the same arguments: while the save runs, that call joins it instead of starting another.",
      );
    });

    test("refuses a later step that names another operation", async () => {
      const steps = [progress(operationId), progress(randomUUID())];
      const [, save] = definitions({ saveBrowserDownloadStep: async () => steps.shift()! });
      await expect(save!.execute(saveInput, context)).rejects.toThrow("another operation binding");
    });
  });
});
