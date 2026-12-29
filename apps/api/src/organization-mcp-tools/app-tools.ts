import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { createHash } from "node:crypto";
import type { z } from "zod";
import type { OrganizationActionContext } from "../organization-mcp/caller";
import {
  type ActionOutcome,
  type PutTarget,
  SAVE_RETRY_WINDOW_MS,
  action,
  callerKey,
  errorEnvelope,
  errorFacts,
  errorMessage,
  failure,
  inWorkspace,
  json,
  putTarget,
  stableUuid,
  tool,
  uploadFailed,
  webOrigin,
} from "./call-context";
import { putBytes } from "./file-tools";
import {
  type AppCollectionInput,
  AppDescribeInput,
  AppPublishInput,
  AppQueryInput,
  AppSaveInput,
  AppWriteInput,
  AppsListInput,
} from "./inputs";

export const appsList = tool({
  name: "apps_list",
  title: "List apps",
  description: "List the workspace's apps (built in Opengeni, with their own data).",
  input: AppsListInput,
  readOnly: true,
  run: async (context, args) =>
    inWorkspace(context, args.workspaceId, async (workspaceId) => {
      const listed = await action(context, "listArtifactCatalog", {
        pathParameters: { workspaceId },
        query: {
          kind: "site",
          ...(args.query ? { q: args.query } : {}),
          ...(args.limit ? { limit: args.limit } : {}),
          ...(args.cursor ? { cursor: args.cursor } : {}),
        },
      });
      return listed.ok ? json(listed.body) : listed.result;
    }),
});

export const appDescribe = tool({
  name: "app_describe",
  title: "Describe an app's data",
  description:
    "Show an app's data collections, their schemas and record counts, so you can query and write them. Connected agents use app data as viewers unless the person lets this connection manage it.",
  input: AppDescribeInput,
  readOnly: true,
  run: async (context, args) =>
    inWorkspace(context, args.workspaceId, async (workspaceId) => {
      const described = await action(context, "getSiteData", {
        pathParameters: { workspaceId, artifactId: args.appId },
      });
      return described.ok ? json(described.body) : described.result;
    }),
});

export const appQuery = tool({
  name: "app_query",
  title: "Query an app's data",
  description:
    "Read records from an app's collection (where, sort, limit, cursor), or run one of its named SQL queries (sqlQuery, params).",
  input: AppQueryInput,
  readOnly: true,
  run: async (context, args) => {
    const { appId: artifactId, workspaceId: requested, sqlQuery, params, ...query } = args;
    return inWorkspace(context, requested, async (workspaceId) => {
      if (sqlQuery) {
        const ran = await action(context, "runSiteSqlQuery", {
          pathParameters: { workspaceId, artifactId, name: sqlQuery },
          body: { ...(params ? { params } : {}) },
        });
        return ran.ok ? json(ran.body) : ran.result;
      }
      if (!query.collection) return failure("Pass collection, or sqlQuery for a named SQL query.");
      const read = await action(context, "querySiteData", {
        pathParameters: { workspaceId, artifactId },
        body: query,
      });
      return read.ok ? json(read.body) : read.result;
    });
  },
});

export const appWrite = tool({
  name: "app_write",
  title: "Write an app's data",
  description:
    "Create, update or delete records in an app's collections, following each collection's rules for viewers unless this connection manages the app's data.",
  input: AppWriteInput,
  readOnly: false,
  run: async (context, args) => {
    const { appId: artifactId, workspaceId: requested, ...write } = args;
    return inWorkspace(context, requested, async (workspaceId) => {
      const written = await action(context, "writeSiteData", {
        pathParameters: { workspaceId, artifactId },
        body: write,
      });
      return written.ok ? json(written.body) : written.result;
    });
  },
});

/* ------------------------------------------------ saving apps and files */

const PREPARE_APP_UPLOAD = "POST /v1/workspaces/:workspaceId/published-artifacts/uploads";

const PUBLICATION_GET = "sitePublicationPath";

const PUBLICATION_PUT =
  "PUT /v1/workspaces/:workspaceId/published-artifacts/:artifactId/publication";

const PUBLICATION_FIX =
  "POST /v1/workspaces/:workspaceId/published-artifacts/:artifactId/publication/fixes";

function appUrl(context: OrganizationActionContext, workspaceId: string, id: string): string {
  return new URL(`/workspaces/${workspaceId}/apps/${id}`, webOrigin(context)).href;
}

function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

/** The route refused a reused idempotency key. */
/**
 * The route refused a derived key because this same save already used it with
 * another upload: the first try of this save landed.
 */
function isSameSaveConflict(outcome: ActionOutcome): boolean {
  return (
    isKeyConflict(outcome) &&
    /different (publication input|request)/iu.test(errorEnvelope(outcome.body).message ?? "")
  );
}

function isKeyConflict(outcome: ActionOutcome): boolean {
  return (
    !outcome.ok &&
    outcome.status === 409 &&
    /idempotency key was already used/iu.test(errorEnvelope(outcome.body).message ?? "")
  );
}

const KEY_REUSED =
  "This idempotencyKey was already used for another save, so nothing was saved. Pass a new key, or none.";

type AppVersionReceipt = {
  artifact?: { id?: string; title?: string; visibility?: string };
  version?: { id?: string; revision?: number | undefined };
  replayed?: boolean;
};

function savedApp(
  context: OrganizationActionContext,
  workspaceId: string,
  receipt: AppVersionReceipt,
  extra: Record<string, unknown> = {},
) {
  const id = receipt.artifact?.id ?? "";
  return {
    appId: id,
    name: receipt.artifact?.title,
    version: receipt.version?.revision,
    visibility: receipt.artifact?.visibility,
    link: appUrl(context, workspaceId, id),
    replayed: receipt.replayed === true,
    ...extra,
  };
}

type AppDetail = {
  artifact?: {
    id?: string;
    visibility?: string;
    currentVersion?: VersionFacts | null;
  };
  versions?: VersionFacts[];
};

type VersionFacts = {
  id?: string;
  revision?: number;
  sizeBytes?: number;
  createdBySubjectId?: string;
  createdAt?: string;
};

/** The app's current state, as the person sees it. */
async function readApp(
  context: OrganizationActionContext,
  workspaceId: string,
  artifactId: string,
): Promise<{ ok: true; detail: AppDetail } | { ok: false; result: CallToolResult }> {
  const read = await action(context, "getWorkspaceArtifact", {
    pathParameters: { workspaceId, artifactId },
  });
  if (!read.ok) return read;
  return { ok: true, detail: read.body as AppDetail };
}

/** html, files or uploadId as what the app routes take: inline HTML or a finished upload. */
async function appContent(
  context: OrganizationActionContext,
  workspaceId: string,
  args: z.output<typeof AppSaveInput>,
): Promise<
  | {
      ok: true;
      content: { html: string } | { uploadId: string };
      identity: string;
      /** The entry HTML, for recognising a retry; absent for a caller's own upload. */
      entryHtml?: string;
      /** A multi-file build, uploaded only once a save is due. */
      needsUpload?: boolean;
    }
  | { ok: false; result: CallToolResult }
> {
  if (args.html !== undefined)
    return {
      ok: true,
      content: { html: args.html },
      identity: digest(["html", args.html]),
      entryHtml: args.html,
    };
  if (args.uploadId !== undefined)
    return {
      ok: true,
      content: { uploadId: args.uploadId },
      identity: digest(["upload", args.uploadId]),
    };
  const files = args.files ?? [];
  const entryPath = args.entry ?? "index.html";
  const entry = files.find((file) => file.path === entryPath);
  if (!entry || entry.content === undefined)
    return {
      ok: false,
      result: failure(
        `Include the entry HTML ${entryPath} as text in files, or name another with entry.`,
      ),
    };
  for (const file of files) {
    if ((file.content === undefined) === (file.base64 === undefined))
      return { ok: false, result: failure(`Give content or base64 for ${file.path}.`) };
  }
  const identity = digest(["files", entryPath, files]);
  return {
    ok: true,
    content: { html: entry.content },
    identity,
    entryHtml: entry.content,
    needsUpload: files.length > 1,
  };
}

/** Upload a multi-file build; returns the upload to save in place of inline HTML. */
async function uploadFiles(
  context: OrganizationActionContext,
  workspaceId: string,
  args: z.output<typeof AppSaveInput>,
): Promise<{ ok: true; uploadId: string } | { ok: false; result: CallToolResult }> {
  const files = args.files ?? [];
  const entryPath = args.entry ?? "index.html";
  const entry = files.find((file) => file.path === entryPath);
  const assets = files.filter((file) => file !== entry);
  const prepared = await action(context, PREPARE_APP_UPLOAD, { pathParameters: { workspaceId } });
  if (!prepared.ok) return prepared;
  const upload = prepared.body as {
    uploadId?: unknown;
    html?: unknown;
    assets?: unknown;
    source?: unknown;
  };
  const html = putTarget(upload.html);
  const bundle = putTarget(upload.assets);
  if (typeof upload.uploadId !== "string" || !html || !bundle)
    return { ok: false, result: failure("Opengeni returned an unexpected answer; retry.") };
  const encoder = new TextEncoder();
  const parts: Array<[PutTarget, Uint8Array, string]> = [
    [html, encoder.encode(entry?.content ?? ""), "text/html"],
    [
      bundle,
      encoder.encode(
        JSON.stringify({
          files: assets.map((file) => ({
            path: file.path,
            base64: file.base64 ?? Buffer.from(file.content ?? "", "utf8").toString("base64"),
          })),
        }),
      ),
      "application/json",
    ],
  ];
  // The editable source: the text files, so the app can be changed in Opengeni later.
  const source = putTarget(upload.source);
  if (source)
    parts.push([
      source,
      encoder.encode(
        JSON.stringify({
          entrypoint: entryPath,
          files: files
            .filter((file) => file.content !== undefined)
            .map((file) => ({ path: file.path, content: file.content })),
        }),
      ),
      "application/json",
    ]);
  for (const [target, bytes, contentType] of parts) {
    const sent = await putBytes(context, target, bytes, contentType);
    if (!sent.ok)
      return {
        ok: false,
        result: uploadFailed(
          "the app's files",
          sent.status,
          "upload them yourself: call app_save with prepareUpload, PUT the files, then call it with uploadId.",
        ),
      };
  }
  return { ok: true, uploadId: upload.uploadId };
}

/**
 * A retried save whose first try succeeded: the current version is this
 * caller's, recent, the same size, and the key derived from the version before
 * it replays. Returns that version, or null to save normally.
 */
async function replayedVersion(
  context: OrganizationActionContext,
  workspaceId: string,
  args: z.output<typeof AppSaveInput>,
  detail: AppDetail,
  entryHtml: string,
  versionKey: (base: string) => string,
): Promise<AppVersionReceipt | null> {
  const current = detail.artifact?.currentVersion;
  if (context.caller.kind !== "person" || !current?.id || current.revision === undefined)
    return null;
  if (
    current.createdBySubjectId !== context.caller.subjectId ||
    Date.now() - Date.parse(current.createdAt ?? "") > SAVE_RETRY_WINDOW_MS ||
    current.sizeBytes !== new TextEncoder().encode(entryHtml).byteLength
  )
    return null;
  const previous = (detail.versions ?? [])
    .filter((version) => (version.revision ?? 0) < (current.revision ?? 0) && version.id)
    .sort((a, b) => (b.revision ?? 0) - (a.revision ?? 0))[0];
  if (!previous?.id) return null;
  // The route replays by key before checking the version, and refuses a stale
  // version otherwise, so this probe never saves anything new.
  const probe = await action(context, "publishWorkspaceArtifactVersion", {
    pathParameters: { workspaceId, artifactId: args.appId ?? "" },
    body: {
      ...(args.name ? { title: args.name } : {}),
      html: entryHtml,
      ...(args.requestedTools ? { requestedTools: args.requestedTools } : {}),
      expectedCurrentVersionId: previous.id,
      idempotencyKey: versionKey(previous.id),
    },
  });
  if (probe.ok) {
    const receipt = probe.body as AppVersionReceipt;
    return receipt.replayed === true ? receipt : null;
  }
  // The derived key encodes this content, so a refused reuse is this save's
  // first try (it uploaded its files under another upload).
  if (isSameSaveConflict(probe))
    return {
      artifact: { id: args.appId ?? "" },
      version: { revision: current.revision },
      replayed: true,
    };
  return null;
}

/** The app an earlier try of this create made: the caller's newest app of that name. */
async function createdApp(
  context: OrganizationActionContext,
  workspaceId: string,
  name: string,
): Promise<string | null> {
  const listed = await action(context, "listArtifactCatalog", {
    pathParameters: { workspaceId },
    query: { kind: "site", q: name, sort: "newest", limit: 20 },
  });
  if (!listed.ok) return null;
  const items = ((listed.body as { items?: unknown } | null)?.items ?? []) as Array<{
    id?: string;
    title?: string;
    ownedByViewer?: boolean;
    createdAt?: string;
  }>;
  const since = Date.now() - 2 * SAVE_RETRY_WINDOW_MS;
  return (
    items.find(
      (item) =>
        item.title === name &&
        item.ownedByViewer === true &&
        Date.parse(item.createdAt ?? "") >= since,
    )?.id ?? null
  );
}

/** Define or change each named collection; report each one's outcome. */
async function defineCollections(
  context: OrganizationActionContext,
  workspaceId: string,
  artifactId: string,
  collections: Record<string, z.output<typeof AppCollectionInput>>,
) {
  const outcomes: Array<{ name: string; ok: boolean; error?: string }> = [];
  for (const [name, definition] of Object.entries(collections)) {
    const defined = await action(context, "defineSiteDataCollection", {
      pathParameters: { workspaceId, artifactId, name },
      body: definition,
    });
    outcomes.push(
      defined.ok
        ? { name, ok: true }
        : {
            name,
            ok: false,
            error: errorMessage(defined.status ?? 400, defined.body),
          },
    );
  }
  return outcomes;
}

async function rollbackApp(
  context: OrganizationActionContext,
  workspaceId: string,
  artifactId: string,
  revision: number,
  idempotencyKey: string | undefined,
): Promise<CallToolResult> {
  const read = await readApp(context, workspaceId, artifactId);
  if (!read.ok) return read.result;
  const current = read.detail.artifact?.currentVersion;
  const target = (read.detail.versions ?? []).find((version) => version.revision === revision);
  if (!current?.id || !target?.id)
    return failure(`This app has no version ${revision}.`, {
      versions: (read.detail.versions ?? []).map((version) => version.revision),
    });
  if (current.id === target.id)
    return json({
      appId: artifactId,
      version: revision,
      link: appUrl(context, workspaceId, artifactId),
      note: `Version ${revision} is already current.`,
    });
  const key =
    idempotencyKey ??
    stableUuid(
      "mcp-app-rollback",
      workspaceId,
      callerKey(context),
      artifactId,
      current.id,
      target.id,
    );
  const rolled = await action(context, "rollbackWorkspaceArtifact", {
    pathParameters: { workspaceId, artifactId },
    body: {
      versionId: target.id,
      expectedCurrentVersionId: current.id,
      reason: `Rolled back to version ${revision} by a connected agent`,
      idempotencyKey: key,
    },
  });
  if (!rolled.ok) return rolled.result;
  return json(savedApp(context, workspaceId, rolled.body as AppVersionReceipt));
}

export const appSave = tool({
  name: "app_save",
  title: "Save an app",
  description:
    "Create an app in Opengeni from a page you built, or save a new version of one you manage (appId), or roll one back (rollbackTo). Give html (one document), files (a multi-file build) or uploadId (a large build; prepareUpload first). collections defines its app data. A new app is visible only to you until you share it with app_publish. Never put credentials in app code: apps call workspace tools (requestedTools) instead.",
  input: AppSaveInput,
  readOnly: false,
  run: async (context, args) =>
    inWorkspace(context, args.workspaceId, async (workspaceId) => {
      if (args.prepareUpload) {
        const prepared = await action(context, PREPARE_APP_UPLOAD, {
          pathParameters: { workspaceId },
        });
        if (!prepared.ok) return prepared.result;
        return json({
          ...(prepared.body as object),
          nextStep:
            "PUT the entry HTML to html.putUrl and, for a multi-file build, every other file as JSON {files: [{path, base64}]} to assets.putUrl, each with its requiredHeaders. Then call app_save with this uploadId.",
        });
      }
      const given = [args.html, args.files, args.uploadId].filter(
        (value) => value !== undefined,
      ).length;
      if (given > 1) return failure("Give one of html, files or uploadId.");
      if (args.rollbackTo !== undefined) {
        if (!args.appId) return failure("Pass appId to roll an app back.");
        if (given > 0) return failure("Roll back or save new content, not both.");
        return await rollbackApp(
          context,
          workspaceId,
          args.appId,
          args.rollbackTo,
          args.idempotencyKey,
        );
      }
      if (given === 0) {
        if (!args.appId || !args.collections)
          return failure(
            "Give html, files or uploadId (prepareUpload first for a large build), or collections for an existing app.",
          );
        return json({
          appId: args.appId,
          link: appUrl(context, workspaceId, args.appId),
          collections: await defineCollections(context, workspaceId, args.appId, args.collections),
        });
      }
      if (!args.appId && !args.name) return failure("Give the new app a name.");
      const content = await appContent(context, workspaceId, args);
      if (!content.ok) return content.result;
      const tools = args.requestedTools ? { requestedTools: args.requestedTools } : {};
      const callerChoseKey = args.idempotencyKey !== undefined;
      let body: { html: string } | { uploadId: string } = content.content;
      const upload = async (): Promise<CallToolResult | null> => {
        if (!content.needsUpload) return null;
        const sent = await uploadFiles(context, workspaceId, args);
        if (!sent.ok) return sent.result;
        body = { uploadId: sent.uploadId };
        return null;
      };
      let saved: ActionOutcome;
      if (!args.appId) {
        const name = args.name ?? "";
        const key =
          args.idempotencyKey ??
          stableUuid(
            "mcp-app-create",
            workspaceId,
            callerKey(context),
            String(Math.floor(Date.now() / SAVE_RETRY_WINDOW_MS)),
            digest([name, content.identity, args.requestedTools ?? null]),
          );
        const uploadRefused = await upload();
        if (uploadRefused) return uploadRefused;
        saved = await action(context, "createWorkspaceArtifact", {
          pathParameters: { workspaceId },
          body: {
            title: name,
            ...body,
            ...tools,
            visibility: "private",
            idempotencyKey: key,
          },
        });
        if (isKeyConflict(saved)) {
          if (callerChoseKey) return failure(KEY_REUSED, { retrySafe: false });
          if (!saved.ok && !isSameSaveConflict(saved)) return saved.result;
          // An earlier try created it (a multi-file retry uploads anew, so the
          // route sees different input under the same derived key).
          const createdId = await createdApp(context, workspaceId, name);
          if (createdId)
            return json(
              savedApp(context, workspaceId, {
                artifact: { id: createdId, title: name },
                replayed: true,
              }),
            );
          return failure(
            "An earlier try of this save already created the app; find it with apps_list. Pass a new idempotencyKey to create another.",
            { retrySafe: false },
          );
        }
      } else {
        const targetId = args.appId;
        const read = await readApp(context, workspaceId, targetId);
        if (!read.ok) return read.result;
        const current = read.detail.artifact?.currentVersion?.id;
        if (!current) return failure("This app has no version to build on.");
        // The version it builds on is part of a derived key, so saving A, B,
        // then A again makes three versions.
        const versionKey = (base: string) =>
          stableUuid(
            "mcp-app-version",
            workspaceId,
            callerKey(context),
            targetId,
            base,
            digest([args.name ?? null, content.identity, args.requestedTools ?? null]),
          );
        if (!callerChoseKey && content.entryHtml !== undefined) {
          const replay = await replayedVersion(
            context,
            workspaceId,
            args,
            read.detail,
            content.entryHtml,
            versionKey,
          );
          if (replay) return json(savedApp(context, workspaceId, replay));
        }
        const uploadRefused = await upload();
        if (uploadRefused) return uploadRefused;
        saved = await action(context, "publishWorkspaceArtifactVersion", {
          pathParameters: { workspaceId, artifactId: targetId },
          body: {
            ...(args.name ? { title: args.name } : {}),
            ...body,
            ...tools,
            expectedCurrentVersionId: current,
            idempotencyKey: args.idempotencyKey ?? versionKey(current),
          },
        });
        if (isKeyConflict(saved)) {
          if (callerChoseKey) return failure(KEY_REUSED, { retrySafe: false });
          if (!saved.ok && !isSameSaveConflict(saved)) return saved.result;
          // The derived key encodes this content on this version: a multi-file
          // retry of a save that already landed on it.
          const again = await readApp(context, workspaceId, targetId);
          if (!again.ok) return again.result;
          return json(
            savedApp(context, workspaceId, {
              artifact: { id: targetId },
              version: { revision: again.detail.artifact?.currentVersion?.revision },
              replayed: true,
            }),
          );
        }
      }
      if (!saved.ok) return saved.result;
      const receipt = saved.body as AppVersionReceipt;
      const artifactId = receipt.artifact?.id;
      const collections =
        args.collections && artifactId
          ? {
              collections: await defineCollections(
                context,
                workspaceId,
                artifactId,
                args.collections,
              ),
            }
          : {};
      return json(
        savedApp(context, workspaceId, receipt, {
          ...collections,
          ...(args.appId ? {} : { nextStep: "Share it with app_publish when it's ready." }),
        }),
      );
    }),
});

type PublicationView = {
  url?: string;
  hostname?: string;
  access?: string;
  status?: string;
  warnings?: Array<{ code?: string; message?: string; suggestion?: string; fix?: unknown }>;
};

function publicationSummary(publication: PublicationView) {
  return {
    url: publication.url,
    hostname: publication.hostname,
    access: publication.access,
    status: publication.status,
    warnings: publication.warnings ?? [],
  };
}

export const appPublish = tool({
  name: "app_publish",
  title: "Share an app",
  description:
    "Choose who can open an app you manage: only_me, workspace (its members) or public (anyone with the link, on its own hostname). The answer lists readiness warnings; apply their fixes by calling again with fixes. Make an app public only when the person asked for it.",
  input: AppPublishInput,
  readOnly: false,
  openWorld: true,
  run: async (context, args) =>
    inWorkspace(context, args.workspaceId, async (workspaceId) => {
      const path = { workspaceId, artifactId: args.appId };
      const read = await readApp(context, workspaceId, args.appId);
      if (!read.ok) return read.result;
      const before = read.detail.artifact?.visibility === "workspace" ? "workspace" : "private";
      const existing = await action(context, PUBLICATION_GET, { pathParameters: path });
      // Only "not published" (or publishing off on this deployment, also a
      // 404) reads as unpublished; any other failure changes nothing.
      if (!existing.ok && existing.status !== 404) return existing.result;
      const published = existing.ok ? (existing.body as PublicationView) : null;
      const setVisibility = (visibility: "private" | "workspace") =>
        action(context, "updateWorkspaceArtifactVisibility", {
          pathParameters: path,
          body: { visibility },
        });
      const link = appUrl(context, workspaceId, args.appId);
      if (args.access === "only_me") {
        // The owner-only step first, so a refusal changes nothing.
        if (before !== "private") {
          const narrowed = await setVisibility("private");
          if (!narrowed.ok) return narrowed.result;
        }
        if (published?.status === "active") {
          const stopped = await action(context, PUBLICATION_PUT, {
            pathParameters: path,
            body: { status: "unpublished" },
          });
          if (!stopped.ok)
            return failure(
              `The app is now visible only to you, but taking it off the web failed: ${errorMessage(stopped.status ?? 400, stopped.body)} Call app_publish with only_me again.`,
              { retrySafe: true },
            );
        }
        return json({ appId: args.appId, access: "only_me", link });
      }
      const widened = before !== "workspace";
      if (widened) {
        const shared = await setVisibility("workspace");
        if (!shared.ok) return shared.result;
      }
      // Workspace without a hostname stays in the app, unless it was already
      // on the web: then only members may open it there.
      const onTheWeb = args.access === "public" || args.hostname !== undefined;
      const narrow =
        args.access === "workspace" &&
        published?.status === "active" &&
        published.access !== "members";
      let publication = published;
      if (onTheWeb || narrow) {
        const upserted = await action(context, PUBLICATION_PUT, {
          pathParameters: path,
          body: {
            ...(args.hostname ? { label: args.hostname } : {}),
            access: args.access === "public" ? "public" : "members",
            status: "active",
          },
        });
        if (!upserted.ok) {
          const reason = errorMessage(upserted.status ?? 400, upserted.body);
          if (!widened) return upserted.result;
          const restored = await setVisibility("private");
          return failure(
            restored.ok
              ? `${reason} Nothing changed.`
              : `${reason} The app is now visible to the workspace; set it back with app_publish only_me.`,
            errorFacts(upserted.status ?? 400, upserted.body),
          );
        }
        publication = upserted.body as PublicationView;
      }
      const fixed: Array<{ fix: unknown; ok: boolean; error?: string }> = [];
      if (args.fixes?.length && publication) {
        for (const fix of args.fixes) {
          const applied = await action(context, PUBLICATION_FIX, {
            pathParameters: path,
            body: fix,
          });
          if (applied.ok) publication = applied.body as PublicationView;
          fixed.push(
            applied.ok
              ? { fix, ok: true }
              : { fix, ok: false, error: errorMessage(applied.status ?? 400, applied.body) },
          );
        }
      }
      const summary = publication ? publicationSummary(publication) : null;
      const fixable = (summary?.warnings ?? []).some((warning) => warning.fix);
      return json({
        appId: args.appId,
        access: args.access,
        link,
        ...(summary ? { publication: summary } : {}),
        ...(fixed.length ? { fixes: fixed } : {}),
        ...(args.fixes?.length && !publication
          ? { fixesIgnored: "Fixes apply to an app on the web; this one isn't published." }
          : {}),
        ...(fixable
          ? {
              nextStep:
                "Fix the warnings before sharing the link: call app_publish again with fixes (the warnings' fix objects), or change the app.",
            }
          : {}),
      });
    }),
});
