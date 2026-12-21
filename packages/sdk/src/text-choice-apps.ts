import { WorkspaceArtifactRequestedTools } from "@opengeni/contracts";
import type { SessionProxyContext } from "./session-proxy";
import type { TextChoiceRoute } from "./text-choice-routes";
import { pick, records, row, strings } from "./text-choices";
import { readResponse } from "./text-choice-response";

function record(value: unknown) {
  return {
    ...pick(
      value,
      "id",
      "key",
      "owner",
      "createdBy",
      "updatedBy",
      "version",
      "sizeBytes",
      "createdAt",
      "updatedAt",
    ),
    data: row(row(value).data),
  };
}

function file(value: unknown) {
  return pick(
    value,
    "id",
    "name",
    "contentType",
    "sizeBytes",
    "sha256",
    "scope",
    "owner",
    "createdBy",
    "createdAt",
  );
}

/** Only the display document and the app's own data cross this boundary. Source
 * files, author identities, generation history and native run errors do not. */
export function projectApp(route: TextChoiceRoute, value: unknown, context: SessionProxyContext) {
  const id = context.route!.segments[1];
  const r = row(value);
  const version = (v: Record<string, unknown>) => {
    if (v.artifactId !== id || v.workspaceId !== context.workspaceId)
      throw new Error("Unexpected app version");
    return {
      ...pick(v, "id", "artifactId", "workspaceId", "revision", "contentType", "createdAt"),
      requestedTools: readResponse(WorkspaceArtifactRequestedTools, v.requestedTools),
    };
  };
  switch (route) {
    case "app": {
      const app = row(r.artifact);
      if (app.id !== id || app.workspaceId !== context.workspaceId)
        throw new Error("Unexpected app");
      return {
        artifact: {
          ...pick(
            app,
            "id",
            "workspaceId",
            "slug",
            "title",
            "description",
            "status",
            "visibility",
            "createdAt",
            "updatedAt",
          ),
          currentVersion: app.currentVersion === null ? null : version(row(app.currentVersion)),
        },
        versions: records(r.versions).map(version),
        versionsTruncated: r.versionsTruncated === true,
        events: [],
        eventsTruncated: true,
      };
    }
    case "app-content":
      if (
        r.artifactId !== id ||
        r.versionId !== new URL(context.request.url).searchParams.get("versionId") ||
        typeof r.html !== "string" ||
        r.contentType !== "text/html"
      )
        throw new Error("Unexpected app content");
      return {
        ...pick(r, "artifactId", "versionId", "html", "assetBaseUrl", "contentType"),
        requestedTools: readResponse(WorkspaceArtifactRequestedTools, r.requestedTools),
      };
    case "app-syncs":
      return {
        syncs: records(r.syncs).map((sync) => {
          const run = sync.lastRun ? row(sync.lastRun) : null;
          return {
            ...pick(sync, "id", "name", "collection", "table", "mode", "active", "optedIn"),
            lastRun: run
              ? {
                  ...pick(run, "status", "at"),
                  error: run.error ? "Sync failed." : null,
                  summary: run.summary
                    ? pick(
                        run.summary,
                        "received",
                        "written",
                        "skipped",
                        "truncated",
                        "pages",
                        "removed",
                      )
                    : null,
                }
              : null,
          };
        }),
      };
    case "app-get":
      return { record: record(r.record) };
    case "app-query":
      return { ...pick(r, "nextCursor", "count"), records: records(r.records).map(record) };
    case "app-write":
      return {
        results: records(r.results).map((item) =>
          item.op === "delete"
            ? { op: "delete", deleted: pick(item.deleted, "id") }
            : { ...pick(item, "op", "replayed"), record: record(item.record) },
        ),
      };
    case "app-files":
      return { ...pick(r, "nextCursor"), files: records(r.files).map(file) };
    case "app-upload":
      return file(r);
    case "app-file-url":
      return { ...pick(r, "url", "expiresAt"), file: file(r.file) };
    case "app-delete-file":
      return { deleted: pick(r.deleted, "id") };
    case "app-sql":
      return {
        ...pick(r, "truncated", "rowsRead", "rowsWritten"),
        columns: strings(r.columns),
        rows: records(r.rows),
      };
    case "app-notify":
      return pick(r, "key", "delivered", "skipped", "overLimit");
    case "app-server":
      return {
        ...pick(r, "status", "body", "bodyEncoding", "runId"),
        headers: Object.fromEntries(
          Object.entries(row(r.headers)).filter(([, v]) => typeof v === "string"),
        ),
      };
    default:
      throw new Error("Unsupported app operation");
  }
}
