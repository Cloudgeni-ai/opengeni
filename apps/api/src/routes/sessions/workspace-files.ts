import {
  FsDeleteRequest,
  FsListBatchRequest,
  FsListRequest,
  FsMkdirRequest,
  FsMoveRequest,
  FsReadRequest,
  FsWriteRequest,
  GitDiffRequest,
  GitLogRequest,
  GitReadBatchRequest,
  GitShowRequest,
  GitStatusRequest,
  PublishSandboxFileArtifactRequest,
} from "@opengeni/contracts";
import { requireAccessGrant, requireAccessGrantAuthorization } from "@opengeni/core";
import {
  getSession,
  latestWorkspaceCapture,
  recordAuditEvent,
  sessionLatestWorkspaceCapture,
  workspaceCaptureAtRevision,
} from "@opengeni/db";
import type { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import {
  SANDBOX_FILE_PUBLISH_WAIT_MS,
  publishSandboxFileArtifact,
} from "../../sandbox-file-artifacts";
import { runConcurrentChannelAReads } from "../../sandbox/channel-a/handle-cache";
import { withChannelA, withChannelARead } from "../../sandbox/channel-a";
import {
  WorkspaceCaptureManifestCache,
  serveWorkspaceCapture,
  serveWorkspaceCaptureFile,
} from "../workspace-capture";
import { parseChannelABody } from "./projection";
import type { SessionRouteDeps, SessionRouteHelpers } from "./route-context";

export function registerWorkspaceFileRoutes(
  app: Hono,
  deps: SessionRouteDeps,
  helpers: SessionRouteHelpers,
): void {
  const { db, objectStorage } = deps;
  const { channelAServices, channelAPreamble } = helpers;
  const workspaceCaptureManifestCache = new WorkspaceCaptureManifestCache();

  // ── FileSystem ──────────────────────────────────────────────────────────
  app.post("/v1/workspaces/:workspaceId/sessions/:sessionId/fs/list", async (c) => {
    const ctx = await channelAPreamble(c, "files:read", "fs.list");
    const req = await parseChannelABody(c, FsListRequest);
    const out = await withChannelARead(channelAServices, ctx, ({ service }) => service.fsList(req));
    return c.json(out);
  });

  app.post("/v1/workspaces/:workspaceId/sessions/:sessionId/fs/list-batch", async (c) => {
    const ctx = await channelAPreamble(c, "files:read", "fs.list-batch");
    const req = await parseChannelABody(c, FsListBatchRequest);
    const out = await withChannelARead(channelAServices, ctx, async ({ service }) => ({
      results: await runConcurrentChannelAReads(
        req.requests.map((request) => async () => await service.fsList(request)),
      ),
    }));
    return c.json(out);
  });

  app.post("/v1/workspaces/:workspaceId/sessions/:sessionId/fs/read", async (c) => {
    const ctx = await channelAPreamble(c, "files:read", "fs.read");
    const req = await parseChannelABody(c, FsReadRequest);
    const out = await withChannelARead(channelAServices, ctx, ({ service }) => service.fsRead(req));
    return c.json(out);
  });

  app.post("/v1/workspaces/:workspaceId/sessions/:sessionId/fs/read-workspace", async (c) => {
    const ctx = await channelAPreamble(c, "files:read", "fs.read");
    const req = await parseChannelABody(c, FsReadRequest);
    const out = await withChannelARead(channelAServices, ctx, ({ service }) =>
      service.fsRead({ ...req, workspaceOnly: true }),
    );
    return c.json(out);
  });

  app.post("/v1/workspaces/:workspaceId/sessions/:sessionId/artifacts/publish", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const authorization = await requireAccessGrantAuthorization(
      c,
      deps,
      workspaceId,
      "files:upload",
    );
    const ctx = await channelAPreamble(c, "files:read", "artifact.publish");
    const request = await parseChannelABody(c, PublishSandboxFileArtifactRequest);
    // A large file uploads from the sandbox as a job. Callers opting in with
    // respondAsync=true get 202 with its progress while it moves, and publish
    // the same path again to follow it; others keep the final-only contract.
    const respondAsync = c.req.query("respondAsync") === "true";
    const published = await publishSandboxFileArtifact(deps, {
      grant: ctx.grant,
      authorization,
      session: ctx.session,
      path: request.path,
      visibility: request.visibility,
      signal: ctx.waitSignal,
      ...(respondAsync ? { waitMs: SANDBOX_FILE_PUBLISH_WAIT_MS } : {}),
    });
    return published.type === "sandbox_file_upload" ? c.json(published, 202) : c.json(published);
  });

  app.post("/v1/workspaces/:workspaceId/sessions/:sessionId/fs/write", async (c) => {
    const ctx = await channelAPreamble(c, "files:write", "fs.write");
    const req = await parseChannelABody(c, FsWriteRequest);
    const out = await withChannelA(channelAServices, ctx, ({ service }) => service.fsWrite(req));
    return c.json(out);
  });

  app.post("/v1/workspaces/:workspaceId/sessions/:sessionId/fs/delete", async (c) => {
    const ctx = await channelAPreamble(c, "files:write", "fs.delete");
    const req = await parseChannelABody(c, FsDeleteRequest);
    const out = await withChannelA(channelAServices, ctx, ({ service }) => service.fsDelete(req));
    return c.json(out);
  });

  app.post("/v1/workspaces/:workspaceId/sessions/:sessionId/fs/move", async (c) => {
    const ctx = await channelAPreamble(c, "files:write", "fs.move");
    const req = await parseChannelABody(c, FsMoveRequest);
    const out = await withChannelA(channelAServices, ctx, ({ service }) => service.fsMove(req));
    return c.json(out);
  });

  app.post("/v1/workspaces/:workspaceId/sessions/:sessionId/fs/mkdir", async (c) => {
    const ctx = await channelAPreamble(c, "files:write", "fs.mkdir");
    const req = await parseChannelABody(c, FsMkdirRequest);
    const out = await withChannelA(channelAServices, ctx, ({ service }) => service.fsMkdir(req));
    return c.json(out);
  });

  // ── Git (read-only) ─────────────────────────────────────────────────────
  app.post("/v1/workspaces/:workspaceId/sessions/:sessionId/git/status", async (c) => {
    const ctx = await channelAPreamble(c, "files:read", "git.status");
    const req = await parseChannelABody(c, GitStatusRequest);
    const out = await withChannelARead(channelAServices, ctx, ({ service }) =>
      service.gitStatus(req),
    );
    return c.json(out);
  });

  app.post("/v1/workspaces/:workspaceId/sessions/:sessionId/git/diff", async (c) => {
    const ctx = await channelAPreamble(c, "files:read", "git.diff");
    const req = await parseChannelABody(c, GitDiffRequest);
    const out = await withChannelARead(channelAServices, ctx, ({ service }) =>
      service.gitDiff(req),
    );
    return c.json(out);
  });

  app.post("/v1/workspaces/:workspaceId/sessions/:sessionId/git/read-batch", async (c) => {
    const ctx = await channelAPreamble(c, "files:read", "git.read-batch");
    const req = await parseChannelABody(c, GitReadBatchRequest);
    const out = await withChannelARead(channelAServices, ctx, async ({ service }) => {
      type StatusResult = Awaited<ReturnType<typeof service.gitStatus>>;
      type DiffResult = Awaited<ReturnType<typeof service.gitDiff>>;
      type ReadResult =
        | { requestIndex: number; kind: "status"; value: StatusResult }
        | { requestIndex: number; kind: "diff"; value: DiffResult };
      const operations: Array<() => Promise<ReadResult>> = [];
      req.requests.forEach((request, requestIndex) => {
        operations.push(async () => ({
          requestIndex,
          kind: "status" as const,
          value: await service.gitStatus(request.status),
        }));
        if (request.diff) {
          const diffRequest = request.diff;
          operations.push(async () => ({
            requestIndex,
            kind: "diff" as const,
            value: await service.gitDiff(diffRequest),
          }));
        }
      });

      const reads = await runConcurrentChannelAReads(operations);
      const statuses = new Map<number, StatusResult>();
      const diffs = new Map<number, DiffResult>();
      for (const read of reads) {
        if (read.kind === "status") statuses.set(read.requestIndex, read.value);
        else diffs.set(read.requestIndex, read.value);
      }

      return {
        results: req.requests.map((request, requestIndex) => {
          const status = statuses.get(requestIndex);
          if (!status) {
            throw new Error(`Workspace Git batch omitted status result ${requestIndex}.`);
          }
          const diff = request.diff ? diffs.get(requestIndex) : undefined;
          if (request.diff && !diff) {
            throw new Error(`Workspace Git batch omitted diff result ${requestIndex}.`);
          }
          return { status, ...(diff ? { diff } : {}) };
        }),
      };
    });
    return c.json(out);
  });

  app.post("/v1/workspaces/:workspaceId/sessions/:sessionId/git/log", async (c) => {
    const ctx = await channelAPreamble(c, "files:read", "git.log");
    const req = await parseChannelABody(c, GitLogRequest);
    const out = await withChannelARead(channelAServices, ctx, ({ service }) => service.gitLog(req));
    return c.json(out);
  });

  app.post("/v1/workspaces/:workspaceId/sessions/:sessionId/git/show", async (c) => {
    const ctx = await channelAPreamble(c, "files:read", "git.show");
    const req = await parseChannelABody(c, GitShowRequest);
    const out = await withChannelARead(channelAServices, ctx, ({ service }) =>
      service.gitShow(req),
    );
    return c.json(out);
  });

  // ── Workspace capture (read-only; served from DB + object storage, NO box) ──
  // Grant-first (files:read) then a pure DB/storage read — deliberately NOT the
  // channelAPreamble path: a capture is the durable turn-end snapshot, served
  // without warming a machine (the <200ms cold paint). No ownership-flag gate:
  // absent captures return {available:false} (200) so the client falls back to
  // the live/wake path — the feature degrades to today's behavior, never worse.
  app.get("/v1/workspaces/:workspaceId/sessions/:sessionId/workspace/capture", async (c) => {
    const workspaceId = c.req.param("workspaceId") ?? "";
    const grant = await requireAccessGrant(c, deps, workspaceId, "files:read");
    const sessionId = c.req.param("sessionId") ?? "";
    const lookup = await sessionLatestWorkspaceCapture(db, workspaceId, sessionId);
    if (!lookup.sessionExists) {
      throw new HTTPException(404, { message: "session not found" });
    }
    if (!objectStorage) {
      // No storage configured → no captures can exist. Cold-fallback, not an error.
      return c.json({ available: false });
    }
    return c.json(
      await serveWorkspaceCapture(
        lookup.capture,
        objectStorage,
        workspaceCaptureManifestCache,
        (fact) =>
          recordAuditEvent(db, {
            accountId: grant.accountId,
            workspaceId,
            subjectId: grant.subjectId,
            action: "file.signed_url.issued",
            targetType: "workspace_capture",
            targetId: sessionId,
            metadata: { sessionId, ...fact },
          }),
      ),
    );
  });

  app.get("/v1/workspaces/:workspaceId/sessions/:sessionId/workspace/capture/file", async (c) => {
    const workspaceId = c.req.param("workspaceId") ?? "";
    const grant = await requireAccessGrant(c, deps, workspaceId, "files:read");
    const sessionId = c.req.param("sessionId") ?? "";
    const path = c.req.query("path");
    if (!path) {
      throw new HTTPException(400, {
        message: "path query parameter is required",
      });
    }
    const session = await getSession(db, workspaceId, sessionId);
    if (!session) {
      throw new HTTPException(404, { message: "session not found" });
    }
    if (!objectStorage) {
      throw new HTTPException(404, { message: "capture not found" });
    }
    // Explicit ?revision pins a specific capture; omitted → latest.
    const revisionParam = c.req.query("revision");
    let row;
    if (revisionParam !== undefined && revisionParam !== "") {
      const revision = Number(revisionParam);
      if (!Number.isInteger(revision) || revision < 0) {
        throw new HTTPException(400, {
          message: "revision must be a non-negative integer",
        });
      }
      row = await workspaceCaptureAtRevision(db, workspaceId, sessionId, revision);
    } else {
      row = await latestWorkspaceCapture(db, workspaceId, sessionId);
    }
    return c.json(
      await serveWorkspaceCaptureFile(row, path, objectStorage, (fact) =>
        recordAuditEvent(db, {
          accountId: grant.accountId,
          workspaceId,
          subjectId: grant.subjectId,
          action: "file.signed_url.issued",
          targetType: "workspace_capture",
          targetId: sessionId,
          // The captured PATH is workspace-file identity (like a filename),
          // not content; the signed URL and object key are never recorded.
          metadata: { sessionId, path, ...fact },
        }),
      ),
    );
  });
}
