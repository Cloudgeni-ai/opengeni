import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

const routeUrl = new URL("../src/routes/browser-sessions.ts", import.meta.url);

// Module mocks live in an isolated process, as in the recording save fixture.
async function downloadSaveRouteFixture() {
  const routeHref = process.argv[2]!;
  const resolveFromApi = (name: string) => Bun.resolveSync(name, new URL("..", routeHref).pathname);
  const { mock } = await import("bun:test");
  const { randomUUID } = await import("node:crypto");
  const { Hono } = (await import(resolveFromApi("hono"))) as typeof import("hono");
  const db = (await import(resolveFromApi("@opengeni/db"))) as typeof import("@opengeni/db");
  const core = (await import(resolveFromApi("@opengeni/core"))) as typeof import("@opengeni/core");
  const { testSettings } = (await import(
    resolveFromApi("@opengeni/testing")
  )) as typeof import("@opengeni/testing");
  const accountId = randomUUID(),
    workspaceId = randomUUID(),
    browserSessionId = randomUUID(),
    sourceSessionId = randomUUID(),
    machineId = randomUUID(),
    instanceId = randomUUID(),
    controllerGeneration = randomUUID(),
    downloadId = randomUUID(),
    operationId = randomUUID(),
    fileId = randomUUID(),
    uploadId = randomUUID();
  const grant = {
    accountId,
    workspaceId,
    subjectId: "synthetic-user",
    permissions: ["sessions:control", "files:upload"],
  };
  const placement = { kind: "connected_machine", sandboxId: machineId };
  const download = {
    id: downloadId,
    browserSessionId,
    controllerGeneration,
    targetId: null,
    filename: "large.bin",
    status: "completed",
    receivedBytes: 294 * 1024 * 1024,
    totalBytes: 294 * 1024 * 1024,
    sha256: "a".repeat(64),
    version: 2,
    startedAt: "2026-01-01T00:00:00.000Z",
    settledAt: "2026-01-01T00:01:00.000Z",
    failureCode: null,
  };
  const response = {
    download,
    destinationPath: "downloads/large.bin",
    fileId,
    operationId,
    replayed: false,
  };
  const saved = {
    operationId,
    browserSessionId,
    controllerGeneration,
    sourceSessionId,
    destinationPath: response.destinationPath,
    overwrite: false,
    fileId,
    uploadId,
    objectKey: `workspaces/${workspaceId}/files/${fileId}/original/large.bin`,
    safeFilename: "large.bin",
    contentType: "application/octet-stream",
    download,
    state: "prepared",
    response: null as typeof response | null,
  };
  const file = {
    id: fileId,
    objectKey: saved.objectKey,
    bucket: "test",
    status: "pending_upload",
    contentType: saved.contentType,
    sizeBytes: download.receivedBytes,
    sha256: download.sha256,
  };
  const upload = {
    id: uploadId,
    status: "pending",
    file,
    expiresAt: new Date(Date.now() + 60_000),
  };
  const events: string[] = [];
  const imports: Array<number | null> = [];
  let importing = false;
  // Steps a synchronous save's import still reports running before it ends.
  let importingSteps = 0;
  mock.module(resolveFromApi("@opengeni/db"), () => ({
    ...db,
    getBrowserSessionControlRecord: async () => ({
      sourceSessionId,
      tokenGeneration: 1,
      controllerHostSandboxGroupId: null,
      networkRouteAuthority: null,
      session: {
        id: browserSessionId,
        workspaceId,
        lifecycle: "active",
        placement,
        controller: {
          controllerId: "opengeni-browserd",
          controllerGeneration,
          placementInstanceId: instanceId,
        },
        driverId: "opengeni.cdp.v1",
        engine: "chromium",
        headless: true,
        linkedComputerSessionId: null,
        networkRouteId: null,
      },
    }),
    getSession: async () => ({ id: sourceSessionId, workspaceId, activeSandboxId: machineId }),
    getSessionAuthorityProjection: async () => null,
    getBrowserDownloadPrivateOwner: async () => null,
    touchBrowserSessionController: async () => true,
    // Saves are found by their own operation id; a save that asks to join
    // finds the running one by its request.
    findBrowserDownloadSave: async (
      _db: unknown,
      identity: { request: { operationId: string } },
    ) => (identity.request.operationId === operationId ? saved : null),
    findRunningBrowserDownloadSave: async () => (saved.state === "completed" ? null : saved),
    getRetainedBrowserDownload: async () => null,
    prepareBrowserDownloadSave: async () => saved,
    getFileUpload: async () => upload,
    recordFileUploadObjectPlan: async () => undefined,
    completeFileUpload: async () => {
      events.push("finalize");
      file.status = "ready";
      upload.status = "completed";
      return file;
    },
    dispatchBrowserDownloadSave: async () => {
      events.push("dispatch");
      saved.state = "dispatched";
      return { dispatchedNow: true };
    },
    completeBrowserDownloadSave: async () => {
      events.push("complete");
      saved.state = "completed";
      saved.response = response;
      return response;
    },
    // The save is recorded from the import job's receipt.
    settleBrowserDownloadSaveFromImport: async (
      _db: unknown,
      input: { operationId: string; receipt: { destinationPathSha256: string } },
    ) => {
      if (
        input.operationId !== operationId ||
        input.receipt.destinationPathSha256 !==
          db.browserDownloadDestinationPathSha256(saved.destinationPath)
      )
        throw new Error("wrong receipt");
      events.push("complete");
      saved.state = "completed";
      saved.response = response;
      return { kind: "completed", response };
    },
    recordAuditEvent: async () => undefined,
  }));
  mock.module(resolveFromApi("@opengeni/core"), () => ({
    ...core,
    requireAccessGrant: async () => grant,
    requireSessionAuthorization: async () => ({}),
    requireLimit: async () => undefined,
    recordWorkspaceUsage: async () => undefined,
  }));
  let finished = false,
    legacy = false;
  const paths: string[] = [];
  const exportWaits: Array<number | null> = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const path = new URL(request.url).pathname;
      paths.push(path.split("/").at(-1)!);
      let data: unknown;
      if (request.method === "GET") data = download;
      else {
        const body = (await request.json()) as {
          operationId: string;
          downloadId: string;
          waitMs?: number;
        };
        if (body.operationId !== operationId || body.downloadId !== downloadId)
          throw new Error("wrong binding");
        if (path.endsWith("/uploads") && legacy)
          return Response.json(
            {
              protocolVersion: 1,
              ok: false,
              error: { code: "resource_not_found", message: "route not found", retryable: false },
            },
            { status: 404 },
          );
        const receipt = {
          operationId,
          downloadId,
          sizeBytes: download.receivedBytes,
          sha256: download.sha256,
          replayed: false,
        };
        if (path.endsWith("/uploads")) {
          exportWaits.push(body.waitMs ?? null);
          if (body.waitMs === undefined || body.waitMs > 45_000) throw new Error("unbounded wait");
          data = finished
            ? { operationId, downloadId, receipt }
            : {
                operationId,
                downloadId,
                receipt: null,
                ...(new URL(request.url).searchParams.get("progress") === "1"
                  ? { uploadedBytes: 1_000 }
                  : {}),
              };
        } else data = receipt;
      }
      return Response.json({ protocolVersion: 1, ok: true, data });
    },
  });
  const channelHref = new URL("../sandbox/channel-a.ts", routeHref).href;
  const channel = await import(channelHref);
  const routed = async (
    _services: unknown,
    _context: unknown,
    callback: (handle: unknown) => Promise<unknown>,
  ) =>
    await callback({
      routingSession: {
        prime: async () => ({
          kind: "selfhosted",
          sandboxId: machineId,
          providerInstanceId: instanceId,
          session: {
            resolveExposedPort: async () => ({ host: "127.0.0.1", port: server.port, tls: false }),
          },
        }),
      },
      lease: null,
      service: {
        importWorkspaceFile: async (input: {
          destinationPath: string;
          sizeBytes: number;
          sha256: string;
        }) => {
          events.push("import");
          return input;
        },
        // The sandbox's download job: still moving while `importing` holds,
        // then finished; a save that follows it joins the same job.
        finishWorkspaceFileImport: async (id: string) => {
          if (id !== operationId) throw new Error("wrong import finished");
        },
        beginWorkspaceFileImport: async (
          input: { destinationPath: string; sizeBytes: number; sha256: string },
          options: { waitMs?: number; keepResult?: boolean },
        ) => {
          if (!options.keepResult) throw new Error("the save must keep the import's receipt");
          imports.push(options.waitMs ?? null);
          const running = importing || importingSteps > 0;
          if (importingSteps > 0) importingSteps--;
          if (!running) {
            events.push("import");
            return { state: "completed", receipt: input };
          }
          events.push("importing");
          return {
            state: "running",
            transferredBytes: Math.floor(input.sizeBytes / 3),
            sizeBytes: input.sizeBytes,
          };
        },
      },
    });
  mock.module(channelHref, () => ({ ...channel, withChannelARead: routed, withChannelA: routed }));
  const { registerBrowserSessionRoutes } = await import(routeHref);
  const app = new Hono();
  app.onError((error, context) => {
    const refusal = error as { status?: number; code?: string; retryable?: boolean };
    return context.json(
      { message: error.message, code: refusal.code, retryable: refusal.retryable },
      refusal.status === 409 ? 409 : 500,
    );
  });
  registerBrowserSessionRoutes(app, {
    settings: testSettings({ delegationSecret: "synthetic-controller-authority" }),
    db: {},
    bus: {},
    objectStorage: {
      bucket: "test",
      maxSinglePutSizeBytes: 5_000_000_000,
      createPutUrl: async () => ({
        url: "https://storage.example.test/file",
        requiredHeaders: {},
        expiresAt: upload.expiresAt,
      }),
      createGetUrl: async () => ({
        url: "https://storage.example.test/file",
        expiresAt: upload.expiresAt,
      }),
      fileExists: async () => true,
      headFile: async () => ({
        ContentLength: download.receivedBytes,
        ContentType: saved.contentType,
        Metadata: { sha256: download.sha256 },
      }),
    },
  } as never);
  const save = async (
    asyncResponse = true,
    request: { operationId?: string; joinRunning?: boolean; waitMs?: string } = {},
  ) => {
    const query = asyncResponse
      ? `?respondAsync=true${request.joinRunning ? "&joinRunning=true" : ""}${request.waitMs !== undefined ? `&waitMs=${request.waitMs}` : ""}`
      : "";
    const result = await app.request(
      `https://api.example.test/v1/workspaces/${workspaceId}/browser-sessions/${browserSessionId}/downloads/${downloadId}/save${query}`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          operationId: request.operationId ?? operationId,
          destinationPath: saved.destinationPath,
        }),
      },
    );
    return { status: result.status, body: (await result.json()) as Record<string, unknown> };
  };
  const reset = () => {
    saved.state = "prepared";
    saved.response = null;
    upload.status = "pending";
    file.status = "pending_upload";
    events.length = 0;
    paths.length = 0;
    imports.length = 0;
    exportWaits.length = 0;
  };
  try {
    const pending = await save();
    const pendingState = {
      status: pending.status,
      state: pending.body.state,
      transferredBytes: pending.body.transferredBytes,
      sizeBytes: pending.body.sizeBytes,
      saveState: saved.state,
      events: [...events],
    };
    finished = true;
    importing = true;
    const moving = await save();
    const importingState = {
      status: moving.status,
      state: moving.body.state,
      transferredBytes: moving.body.transferredBytes,
      sizeBytes: moving.body.sizeBytes,
      saveState: saved.state,
      events: [...events],
    };
    importing = false;
    const complete = await save();
    const replay = await save();
    const completed = {
      status: complete.status,
      replay: replay.status,
      destinationPath: complete.body.destinationPath,
      events: [...events],
      imports: [...imports],
    };
    reset();
    finished = false;
    // Another call for the same request, under its own operation id, joins
    // the running save: it follows that operation and names it.
    const joining = await save(true, { operationId: randomUUID(), joinRunning: true });
    finished = true;
    const joined = await save(true, { operationId: randomUUID(), joinRunning: true });
    const joins = {
      moving: { status: joining.status, followed: joining.body.operationId === operationId },
      done: { status: joined.status, followed: joined.body.operationId === operationId },
    };
    reset();
    importingSteps = 2;
    const synchronous = await save(false);
    const compatibility = {
      status: synchronous.status,
      paths: [...paths],
      imports: [...imports],
    };
    // A caller with 5 seconds to give: neither leg waits longer than what
    // is left of them (at most 45 seconds each, 90 in all).
    reset();
    finished = true;
    importing = true;
    const bounded = await save(true, { waitMs: "5000" });
    const boundedStep = {
      status: bounded.status,
      state: bounded.body.state,
      exportWaits: [...exportWaits],
      imports: [...imports],
    };
    const nothing = await save(true, { waitMs: "0" });
    const invalid = await save(true, { waitMs: "90001" });
    const waits = {
      bounded: boundedStep,
      none: { status: nothing.status, state: nothing.body.state, imports: [...imports] },
      // This app reports every error as 500; the real one answers 400.
      invalid: invalid.body.message,
    };
    importing = false;
    reset();
    legacy = true;
    const fallback = await save();
    const fallbackPaths = [...paths];
    // A download that can't be saved is refused with the state it is in.
    const refusals: unknown[] = [];
    const refuse = async (change: Record<string, unknown>) => {
      const before = { ...download };
      Object.assign(download, change);
      const refused = await save(true, { operationId: randomUUID() });
      Object.assign(download, before);
      const error = refused.body as { message?: string; retryable?: boolean; code?: string };
      refusals.push([refused.status, error.code, error.retryable, error.message]);
    };
    await refuse({
      status: "in_progress",
      receivedBytes: 5,
      totalBytes: 12,
      sha256: null,
      settledAt: null,
    });
    await refuse({ status: "cancelled", receivedBytes: 5, totalBytes: 0, sha256: null });
    console.log(
      JSON.stringify({
        pending: pendingState,
        importing: importingState,
        completed,
        compatibility,
        join: joins,
        waits,
        fallback: { status: fallback.status, paths: fallbackPaths },
        refusals,
      }),
    );
  } finally {
    server.stop(true);
  }
}

test("bounded save progress preserves the operation until verified bytes are imported", async () => {
  const directory = await mkdtemp("/tmp/og-api-download-save-");
  const script = join(directory, "fixture.ts");
  await writeFile(script, `(${downloadSaveRouteFixture.toString()})()`, { mode: 0o600 });
  const child = Bun.spawn([process.execPath, "--no-env-file", script, routeUrl.href], {
    stdout: "pipe",
    stderr: "pipe",
  });
  try {
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expect(stderr).toBe("");
    expect(code).toBe(0);
    const result = JSON.parse(stdout);
    expect(result.pending).toEqual({
      status: 202,
      state: "uploading",
      transferredBytes: 1_000,
      sizeBytes: 294 * 1024 * 1024,
      saveState: "prepared",
      events: [],
    });
    // Once the bytes are in storage, the sandbox downloads them as a job: a
    // save while it moves answers 202 with its progress and keeps the
    // operation, and the next save follows the same job to the receipt.
    expect(result.importing).toEqual({
      status: 202,
      state: "importing",
      transferredBytes: Math.floor((294 * 1024 * 1024) / 3),
      sizeBytes: 294 * 1024 * 1024,
      saveState: "dispatched",
      events: ["finalize", "dispatch", "importing"],
    });
    expect(result.refusals).toEqual([
      [
        409,
        "conflict",
        true,
        "The download is still arriving: 5 of 12 bytes so far. Nothing was saved. Save it once browser_downloads lists it as completed. If it stays as it is there, start the download again on the page.",
      ],
      [
        409,
        "conflict",
        false,
        "The download stopped after 5 bytes: it was cancelled or its connection broke off. The browser kept no file. To get the file, start the download again on the page.",
      ],
    ]);
    expect(result.completed).toEqual({
      status: 201,
      replay: 200,
      destinationPath: "downloads/large.bin",
      events: ["finalize", "dispatch", "importing", "dispatch", "import", "complete"],
      imports: [45_000, 45_000],
    });
    // A synchronous save also joins the upload in bounded waits, so a large
    // download is not cut off by one request's timeout.
    expect(result.compatibility.status).toBe(201);
    expect(result.compatibility.paths.at(-1)).toBe("uploads");
    expect(result.compatibility.paths).not.toContain("exports");
    // Its import is followed the same way: bounded steps until it ends.
    expect(result.compatibility.imports).toEqual([45_000, 45_000, 45_000]);
    expect(result.join).toEqual({
      moving: { status: 202, followed: true },
      done: { status: 201, followed: true },
    });
    // A step given 5 seconds waits no longer on either leg; given none, it
    // answers with progress at once; past 90 seconds, it is refused.
    expect(result.waits.bounded.status).toBe(202);
    expect(result.waits.bounded.state).toBe("importing");
    expect(result.waits.bounded.exportWaits).toHaveLength(1);
    expect(result.waits.bounded.exportWaits[0]).toBeGreaterThan(3_000);
    expect(result.waits.bounded.exportWaits[0]).toBeLessThanOrEqual(5_000);
    expect(result.waits.bounded.imports).toHaveLength(1);
    expect(result.waits.bounded.imports[0]).toBeGreaterThan(3_000);
    expect(result.waits.bounded.imports[0]).toBeLessThanOrEqual(5_000);
    expect(result.waits.none.status).toBe(202);
    expect(result.waits.none.imports.at(-1)).toBe(0);
    expect(result.waits.invalid).toBe("integer query is out of range");
    expect(result.fallback.status).toBe(201);
    expect(result.fallback.paths.slice(-2)).toEqual(["uploads", "exports"]);
  } finally {
    if (child.exitCode === null) child.kill();
    await child.exited;
    await rm(directory, { recursive: true, force: true });
  }
}, 30_000);
