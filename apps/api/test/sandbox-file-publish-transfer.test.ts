import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

const moduleUrl = new URL("../src/sandbox-file-artifacts.ts", import.meta.url);

/** Publishes one large sandbox file five times in a separate process (module
 * mocks stay there): the box's digest job is still reading at the first
 * call; its upload job is still moving after the next two calls' wait and
 * finished at the fourth, whose request then fails before the file is
 * durable; the fifth finds the upload recorded as landed and finishes it. */
async function publishTransferFixture() {
  const moduleHref = process.argv[2]!;
  // "follower": the fourth call finishes the upload while a request on
  // another replica follows the same job, which is gone by the time it looks.
  // "expired": an earlier publication of these contents was cleaned up after
  // its upload expired, and its finished job is still in the box.
  const scenario = process.argv[3] ?? "sequential";
  const apiDirectory = new URL("..", moduleHref).pathname;
  const resolveFromApi = (name: string) => Bun.resolveSync(name, apiDirectory);
  const { mock } = await import("bun:test");
  const { randomUUID } = await import("node:crypto");
  const db = (await import(resolveFromApi("@opengeni/db"))) as typeof import("@opengeni/db");
  const core = (await import(resolveFromApi("@opengeni/core"))) as typeof import("@opengeni/core");
  const { testSettings } = (await import(
    resolveFromApi("@opengeni/testing")
  )) as typeof import("@opengeni/testing");
  const accountId = randomUUID(),
    workspaceId = randomUUID(),
    sessionId = randomUUID();
  const sizeBytes = 7 * 1024 ** 3;
  const sha256 = "c".repeat(64);
  const events: string[] = [];
  const waits: Array<number | null> = [];
  const transferKeys = new Set<string>();
  let file: Record<string, unknown> | null = null;
  const upload: { objectUpload: unknown; objectUploadedAt: Date | null } = {
    objectUpload: null,
    objectUploadedAt: null,
  };
  let expiredFileId: string | null = null;
  let expiredJobKey: string | null = null;
  let running = 0;
  let digests = 0;
  let headFailures = scenario === "sequential" ? 1 : 0;
  const fingerprint =
    "7516192768 42 2026-12-20 03:00:00.000000000 +0000 2026-12-20 03:00:00.000000000 +0000";
  mock.module(resolveFromApi("@opengeni/db"), () => ({
    ...db,
    withSessionRlsActorContext: async (_actor: unknown, fn: () => Promise<unknown>) => await fn(),
    getSessionAuthorityProjection: async () => ({
      visibility: "workspace",
      memoryScope: "workspace",
      ownerSubjectId: null,
      scopeSubjectId: null,
    }),
    requireWorkspace: async () => ({ id: workspaceId, accountId }),
    getFile: async (_db: unknown, _workspaceId: string, fileId: string) => {
      if (scenario !== "expired") return file;
      expiredFileId ??= fileId;
      return fileId === expiredFileId ? { id: fileId, status: "failed" } : file;
    },
    prepareGeneratedWorkspaceFile: async (_db: unknown, input: Record<string, unknown>) => {
      events.push("prepare");
      file = {
        id: input.fileId,
        workspaceId,
        status: "pending_upload",
        filename: input.filename,
        safeFilename: input.safeFilename,
        contentType: input.contentType,
        sizeBytes: input.sizeBytes,
        sha256: input.sha256,
        bucket: input.bucket,
        objectKey: input.objectKey,
        updatedAt: new Date().toISOString(),
      };
      return { file, created: true };
    },
    getFileUpload: async () => upload,
    recordFileUploadObjectPlan: async (_db: unknown, input: { objectUpload: unknown }) => {
      events.push("plan");
      upload.objectUpload = input.objectUpload;
    },
    recordFileUploadObjectUploaded: async () => {
      events.push("uploaded-recorded");
      upload.objectUploadedAt = new Date();
    },
    completeFileUpload: async () => {
      events.push("complete");
      file = { ...file!, status: "ready" };
      return file;
    },
    recordSandboxFilePublication: async () => undefined,
  }));
  mock.module(resolveFromApi("@opengeni/core"), () => ({
    ...core,
    resolveNewFileAudience: async () => ({ ownerSubjectId: null, privateOwnerSubjectId: null }),
    requireLimit: async () => undefined,
    recordWorkspaceUsage: async () => undefined,
    fileAccessFor: async () => undefined,
  }));
  const stop = new AbortController();
  let stoppable = true;
  const service = {
    capabilities: () => ({ FileSystem: { root: "/workspace" } }),
    uploadsFilesDirectly: async () => false,
    // Too large to read inline: only a prefix comes back.
    fsRead: async () => ({
      path: "renders/final.mov",
      encoding: "base64",
      content: Buffer.alloc(16, 1).toString("base64"),
      sizeBytes: sizeBytes,
      truncated: true,
      isBinary: true,
      revision: 0,
    }),
    // The digest is a job in the box: still reading at the first call, which
    // the next call joins.
    beginWorkspaceFileDigest: async (
      request: { transferKey: string; path: string },
      options: { waitMs?: number; stopSignal?: AbortSignal },
    ) => {
      transferKeys.add(request.transferKey);
      waits.push(options.waitMs ?? null);
      stoppable &&= options.stopSignal === stop.signal;
      digests += 1;
      events.push("digest");
      return digests === 1
        ? { state: "running", transferredBytes: 512, sizeBytes }
        : { state: "completed", digest: { path: request.path, sizeBytes, sha256, fingerprint } };
    },
    // The job records what it uploads, so a later call needs no digest.
    peekWorkspaceFileExport: async (transferKey: string) => {
      transferKeys.add(transferKey);
      if (scenario === "expired") {
        expiredJobKey ??= transferKey;
        return { state: "done", sizeBytes, sha256, fingerprint, transferredBytes: sizeBytes };
      }
      return running > 0
        ? { state: "running", sizeBytes, sha256, fingerprint, transferredBytes: running * 1024 }
        : null;
    },
    finishWorkspaceFileExport: async () => {
      events.push("finish");
    },
    beginWorkspaceFileExport: async (
      request: {
        transferKey: string;
        upload: () => Promise<{ url: string }>;
      },
      options: { waitMs?: number; stopSignal?: AbortSignal },
    ) => {
      transferKeys.add(request.transferKey);
      waits.push(options.waitMs ?? null);
      stoppable &&= options.stopSignal === stop.signal;
      if (request.transferKey === expiredJobKey) {
        events.push("joined-expired-job");
        return { state: "completed", digest: { path: "renders/final.mov", sizeBytes, sha256 } };
      }
      if (running === 0) {
        const target = await request.upload();
        events.push(`upload:${new URL(target.url).pathname}`);
      }
      running += 1;
      if (running > 3) {
        // The follower: the other request completed the upload and removed
        // the job, so this call finds no job and starts one, which asks for
        // a target and is refused because the upload already landed.
        while (!events.includes("finish")) await new Promise((r) => setTimeout(r, 5));
        events.push("follower-relaunch");
        try {
          await request.upload();
        } catch (error) {
          events.push("follower-refused");
          throw error;
        }
        events.push("follower-uploaded-again");
        return { state: "completed", digest: { path: "renders/final.mov", sizeBytes, sha256 } };
      }
      if (running < 3) {
        events.push("running");
        return { state: "running", transferredBytes: running * 1024, sizeBytes };
      }
      events.push("uploaded");
      return { state: "completed", digest: { path: "renders/final.mov", sizeBytes, sha256 } };
    },
  };
  const channelHref = new URL("./sandbox/channel-a.ts", moduleHref).href;
  const channel = await import(channelHref);
  const routed = async (
    _services: unknown,
    _context: unknown,
    callback: (handle: unknown) => Promise<unknown>,
  ) => await callback({ service, lease: null });
  mock.module(channelHref, () => ({ ...channel, withChannelARead: routed, withChannelA: routed }));
  const { publishSandboxFileArtifact } = await import(moduleHref);
  const objectStorage = {
    bucket: "test",
    maxSinglePutSizeBytes: 5 * 1024 ** 4,
    createPutUrl: async ({ key }: { key: string }) => ({
      url: `https://storage.example.test/${key}`,
      requiredHeaders: {},
      expiresAt: new Date(Date.now() + 60_000),
    }),
    headObject: async () => {
      // The request that saw the upload land fails before the file is
      // durable, as a lost response or a crashed replica would.
      if (headFailures > 0) {
        headFailures -= 1;
        events.push("head-failed");
        throw new Error("synthetic storage failure");
      }
      return headResult();
    },
  };
  const headResult = () => ({
    ContentLength: sizeBytes,
    ContentType: file!.contentType,
    Metadata: { sha256 },
    VersionToken: "v1",
  });
  const deps = {
    settings: testSettings({ sandboxOwnershipEnabled: true }),
    db: {},
    bus: {},
    objectStorage,
  };
  const publish = async () =>
    await publishSandboxFileArtifact(deps, {
      grant: { accountId, workspaceId, subjectId: "synthetic-user", permissions: [] },
      session: { id: sessionId, workspaceId },
      path: "renders/final.mov",
      waitMs: 30_000,
      stopSignal: stop.signal,
    });
  const results: unknown[] = [];
  const settle = (call: Promise<unknown>) =>
    call.catch((error: Error) => ({ type: "error", message: error.message }));
  if (scenario === "follower") {
    for (let call = 0; call < 3; call++) results.push(await settle(publish()));
    results.push(...(await Promise.all([settle(publish()), settle(publish())])));
  } else {
    for (let call = 0; call < 5; call++) results.push(await settle(publish()));
  }
  console.log(
    JSON.stringify({
      results: (results as Array<Record<string, any>>).map((result) => ({
        type: result.type,
        state: result.state ?? null,
        transferredBytes: result.transferredBytes ?? null,
        sizeBytes: result.sizeBytes ?? null,
        artifact: result.artifact ? "ready" : null,
      })),
      events,
      expiredFileId,
      transferKeys: transferKeys.size,
      waitsBounded: waits.every((wait) => wait !== null && wait > 0 && wait <= 30_000),
      stoppable,
      plan: upload.objectUpload,
    }),
  );
}

test("a large publication follows one upload job across calls, without hashing the file again", async () => {
  const directory = await mkdtemp("/tmp/og-api-publish-transfer-");
  const script = join(directory, "fixture.ts");
  await writeFile(script, `(${publishTransferFixture.toString()})()`, { mode: 0o600 });
  const child = Bun.spawn([process.execPath, "--no-env-file", script, moduleUrl.href], {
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
    const size = 7 * 1024 ** 3;
    expect(result.results).toEqual([
      {
        type: "sandbox_file_upload",
        state: "reading",
        transferredBytes: 512,
        sizeBytes: size,
        artifact: null,
      },
      {
        type: "sandbox_file_upload",
        state: "uploading",
        transferredBytes: 1024,
        sizeBytes: size,
        artifact: null,
      },
      {
        type: "sandbox_file_upload",
        state: "uploading",
        transferredBytes: 2048,
        sizeBytes: size,
        artifact: null,
      },
      { type: "error", state: null, transferredBytes: null, sizeBytes: null, artifact: null },
      {
        type: "sandbox_file",
        state: null,
        transferredBytes: null,
        sizeBytes: null,
        artifact: "ready",
      },
    ]);
    // The second call joined the first call's read; once the upload started,
    // later calls followed its job without reading the file again. One signed
    // target, for the call that started the upload.
    expect(result.events.filter((event: string) => event === "digest")).toEqual([
      "digest",
      "digest",
    ]);
    expect(result.events.filter((event: string) => event.startsWith("upload:"))).toHaveLength(1);
    expect(result.events.filter((event: string) => event === "plan")).toEqual(["plan"]);
    // The upload was recorded as landed before the request that saw it
    // failed, so the next request finished it from that record: no second
    // upload, no discarded parts, and the job removed only once durable.
    expect(result.events.slice(result.events.indexOf("uploaded"))).toEqual([
      "uploaded",
      "uploaded-recorded",
      "head-failed",
      "complete",
      "finish",
    ]);
    expect(result.transferKeys).toBe(1);
    expect(result.waitsBounded).toBeTrue();
    // Stopping the call reaches both the read and the upload.
    expect(result.stoppable).toBeTrue();
    expect(result.plan).toMatchObject({ kind: "single" });
  } finally {
    if (child.exitCode === null) child.kill();
    await child.exited;
    await rm(directory, { recursive: true, force: true });
  }
}, 30_000);

test("a request on another replica that follows the job while it is finalized returns the receipt, never lost", async () => {
  const directory = await mkdtemp("/tmp/og-api-publish-transfer-");
  const script = join(directory, "fixture.ts");
  await writeFile(script, `(${publishTransferFixture.toString()})()`, { mode: 0o600 });
  const child = Bun.spawn([process.execPath, "--no-env-file", script, moduleUrl.href, "follower"], {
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
    // Both concurrent requests end with the published file.
    expect(result.results.slice(3)).toEqual([
      {
        type: "sandbox_file",
        state: null,
        transferredBytes: null,
        sizeBytes: null,
        artifact: "ready",
      },
      {
        type: "sandbox_file",
        state: null,
        transferredBytes: null,
        sizeBytes: null,
        artifact: "ready",
      },
    ]);
    // The follower found the job gone, was refused a second upload because
    // the first had landed, and read the durable file: one upload, one plan,
    // nothing discarded.
    expect(result.events).toContain("follower-refused");
    expect(result.events).not.toContain("follower-uploaded-again");
    expect(result.events.filter((event: string) => event.startsWith("upload:"))).toHaveLength(1);
    expect(result.events.filter((event: string) => event === "plan")).toEqual(["plan"]);
    expect(result.events.filter((event: string) => event === "complete")).toEqual(["complete"]);
  } finally {
    if (child.exitCode === null) child.kill();
    await child.exited;
    await rm(directory, { recursive: true, force: true });
  }
}, 30_000);

test("a file whose earlier publication expired unfinished can be published again", async () => {
  const directory = await mkdtemp("/tmp/og-api-publish-transfer-");
  const script = join(directory, "fixture.ts");
  await writeFile(script, `(${publishTransferFixture.toString()})()`, { mode: 0o600 });
  const child = Bun.spawn([process.execPath, "--no-env-file", script, moduleUrl.href, "expired"], {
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
    expect(
      result.results.map((entry: { state: string | null; artifact: string | null }) =>
        entry.artifact ? entry.artifact : entry.state,
      ),
    ).toEqual(["uploading", "uploading", "ready", "ready", "ready"]);
    // One new upload, to its own object: the expired publication's object is
    // still due for deletion, and its finished job says nothing about this one.
    const uploads = result.events.filter((event: string) => event.startsWith("upload:"));
    expect(uploads).toHaveLength(1);
    expect(uploads[0]).not.toContain(result.expiredFileId);
    expect(result.events).not.toContain("joined-expired-job");
    expect(result.events.filter((event: string) => event === "prepare")).toEqual(["prepare"]);
  } finally {
    if (child.exitCode === null) child.kill();
    await child.exited;
    await rm(directory, { recursive: true, force: true });
  }
}, 30_000);
