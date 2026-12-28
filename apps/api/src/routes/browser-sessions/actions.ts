import {
  type AccessGrant,
  BROWSER_CONTROL_PROTOCOL_VERSION,
  BrowserActionCommand,
  BrowserActionRequest,
  type BrowserActionRequest as BrowserActionRequestValue,
  type BrowserWorkspaceFileAuthority,
  type FileAsset,
  browserActionSecretTexts,
  isPortableUploadFilename,
} from "@opengeni/contracts";
import {
  type ApiRouteDeps,
  type ResolvedSessionAuthorization,
  requireAccessGrant,
} from "@opengeni/core";
import { getFilesForSubject, recordBrowserSignIn } from "@opengeni/db";
import { BrowserControlRequestError } from "@opengeni/runtime/sandbox";
import type { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { type BrowserActionFences, resolveBrowserActionFences } from "../../browser-action-fences";
import { withoutRequestIdleTimeout } from "../../http/request-idle-timeout";
import { requirePlacementAcceptsSecretValues } from "../../interaction-agent-version";
import { observeBrowserActionResult } from "../../interaction-metrics";
import {
  InteractionRouteStages,
  reportInteractionRouteStages,
} from "../../interaction-route-stages";
import {
  resolveInteractionSecretValues,
  syncBrowserPasskeys,
  usesSecretValues,
} from "../../interaction-secrets";
import { withObservationNotice } from "../../sandbox/agent-update";
import type { ActiveBrowserControllers } from "./active-controllers";
import { agentBrowserClosingNotice } from "./errors";
import type { BrowserPlacements } from "./placements";
import {
  BROWSER_WORKSPACE_FILE_AUTHORITY_TTL_SECONDS,
  agentObservationNotices,
  interactionActorForGrant,
  parseJsonBody,
  signedUrlAudienceForPlacement,
} from "./requests";

export function registerBrowserActionRoutes(
  app: Hono,
  deps: ApiRouteDeps,
  placements: BrowserPlacements,
  controllers: ActiveBrowserControllers,
): void {
  const { interactionSecrets, browserRoutePreamble } = placements;
  const { withActiveBrowserController } = controllers;
  app.post(
    "/v1/workspaces/:workspaceId/browser-sessions/:browserSessionId/actions",
    async (context) => {
      const stages = new InteractionRouteStages("act");
      const { workspaceId, grant, browserSessionId } = await browserRoutePreamble(
        context,
        "sessions:control",
      );
      const request = await parseJsonBody(context, BrowserActionRequest);
      const workspaceFileIds = browserUploadFileIds(request.action);
      if (workspaceFileIds.length > 0) {
        await requireAccessGrant(context, deps, workspaceId, "files:read");
      }
      stages.mark("auth");
      const startedAtMs = performance.now();
      // Omitted fences mean the target's current state. Read them once from the
      // live controller in this request (a recovery retry of the callback must
      // replay the same command digest, so it reuses the first read).
      let resolvedFences: BrowserActionFences | null = null;
      // The response waits for the whole batch, which may outlast the
      // server's idle timeout.
      const controllerResult = await withoutRequestIdleTimeout(
        context,
        async () =>
          await withActiveBrowserController(
            context,
            grant,
            workspaceId,
            browserSessionId,
            "session.control",
            "browser.action",
            async ({ sessionClient, binding, record, sourceAuthorization }) => {
              stages.mark("placement");
              // A saved login used here keeps the browser from its clean-up.
              const signedIn = async () =>
                await recordBrowserSignIn(deps.db, {
                  accountId: grant.accountId,
                  workspaceId,
                  browserSessionId,
                });
              const passkeySync = (refresh: boolean, told: readonly string[] = []) =>
                syncBrowserPasskeys({
                  port: interactionSecrets,
                  grant,
                  browserSessionId,
                  controllerGeneration: binding.controllerGeneration,
                  client: sessionClient,
                  refresh,
                  told,
                  onUsed: signedIn,
                  log: (event, fields) => console.warn(event, { browserSessionId, ...fields }),
                });
              // Before the action this browser takes over the principal's passkeys.
              // It is independent of the fence read, so both run together; the
              // action is dispatched only after the takeover settles.
              const passkeyTakeover = passkeySync(true);
              resolvedFences ??= await resolveBrowserActionFences(request, () =>
                sessionClient.targetState(request.targetId),
              );
              stages.mark("fences");
              const commandFields = {
                protocolVersion: BROWSER_CONTROL_PROTOCOL_VERSION,
                operationId: request.operationId,
                browserSessionId,
                controllerGeneration: binding.controllerGeneration,
                targetId: request.targetId,
                ...resolvedFences,
                actor: interactionActorForGrant(grant),
                observationMode: request.observationMode,
                action: request.action,
              };
              // Validate the public command before resolving any reference.
              BrowserActionCommand.parse(commandFields);
              // The uploaded files' total size, when this request staged them,
              // so the action's deadline follows its bytes. A replay of an
              // admitted operation joins what the controller recorded and
              // keeps the deadline for files of any size.
              let uploadBytes: number | undefined;
              if (workspaceFileIds.length > 0) {
                let alreadyAdmitted = false;
                try {
                  await sessionClient.receipt(request.operationId);
                  alreadyAdmitted = true;
                } catch (error) {
                  if (!(error instanceof BrowserControlRequestError && error.status === 404)) {
                    throw error;
                  }
                }
                if (!alreadyAdmitted) {
                  if (!deps.objectStorage) {
                    throw new HTTPException(503, {
                      message: "object storage is not configured",
                    });
                  }
                  const files = await getFilesForSubject(deps.db, {
                    accountId: grant.accountId,
                    workspaceId,
                    subjectId: browserFileAuthoritySubjectId(grant, sourceAuthorization),
                    fileIds: workspaceFileIds,
                  });
                  const ordered = requireAuthorizedBrowserUploadFiles(workspaceFileIds, files);
                  uploadBytes = ordered.reduce((sum, file) => sum + file.sizeBytes, 0);
                  const uploads = await Promise.all(
                    ordered.map(async (file) => {
                      const signed = await deps.objectStorage!.createGetUrl({
                        key: file.objectKey,
                        expiresInSeconds: BROWSER_WORKSPACE_FILE_AUTHORITY_TTL_SECONDS,
                        audience: signedUrlAudienceForPlacement(record.session.placement),
                      });
                      return {
                        filename: file.filename,
                        safeFilename: file.safeFilename,
                        authority: {
                          fileId: file.id,
                          sizeBytes: file.sizeBytes,
                          sha256: browserUploadSha256(file.sha256),
                          download: {
                            url: signed.url,
                            expiresAt: signed.expiresAt.toISOString(),
                          },
                        },
                      };
                    }),
                  );
                  await stageBrowserUploadFiles(
                    (authorities) =>
                      sessionClient.stageWorkspaceFiles({
                        operationId: request.operationId,
                        files: authorities,
                      }),
                    uploads,
                  );
                }
              }
              const passkeyNotices = (await passkeyTakeover)?.notices ?? [];
              let told: string[] = [];
              stages.mark("passkey_pre");
              // Resolved last, right before dispatch, so TOTP codes are fresh (Q-33).
              const secretValues = await resolveInteractionSecretValues({
                port: interactionSecrets,
                grant,
                texts: browserActionSecretTexts(request.action),
                use: {
                  surface: "browser",
                  toolName: "browser_act",
                  operationId: request.operationId,
                  // The page's host, shown to a person asked to approve the use.
                  lookupDestination: async () => {
                    const targets = await sessionClient.listTargets();
                    const url = targets.find((target) => target.id === request.targetId)?.url;
                    return url ? new URL(url).host || null : null;
                  },
                },
                beforeResolve: requirePlacementAcceptsSecretValues(
                  deps.db,
                  grant,
                  workspaceId,
                  record.session.placement,
                ),
              });
              if (usesSecretValues(secretValues)) await signedIn();
              stages.mark("secrets");
              try {
                const [receipt, notice] = await Promise.all([
                  sessionClient.action(
                    BrowserActionCommand.parse({
                      ...commandFields,
                      ...(secretValues === undefined ? {} : { secretValues }),
                    }),
                    agentObservationNotices(grant),
                    { uploadBytes },
                  ),
                  agentBrowserClosingNotice(deps.db, grant, workspaceId, record),
                ]);
                if (!receipt.observation) return receipt;
                told = passkeyNotices.map(({ eventId }) => eventId);
                const observation = [notice, ...passkeyNotices.map(({ text }) => text)].reduce(
                  withObservationNotice,
                  receipt.observation,
                );
                return { ...receipt, observation };
              } finally {
                stages.mark("dispatch");
                // Write back what the action did (new registrations, sign counts)
                // without holding the response: unacknowledged events stay in
                // browserd, and the session's next sync waits for this one.
                void passkeySync(false, told);
              }
            },
            true,
            stages,
          ),
      );
      // The operator-only failure reason is for metrics; callers never see it.
      const { failureReason, ...result } = controllerResult;
      observeBrowserActionResult(
        deps.observability,
        startedAtMs,
        request,
        result,
        failureReason,
        context,
      );
      reportInteractionRouteStages(context, deps.observability, stages);
      return context.json(result);
    },
  );

  app.get(
    "/v1/workspaces/:workspaceId/browser-sessions/:browserSessionId/clipboard",
    async (context) => {
      const { workspaceId, grant, browserSessionId } = await browserRoutePreamble(
        context,
        "sessions:read",
      );
      const result = await withActiveBrowserController(
        context,
        grant,
        workspaceId,
        browserSessionId,
        "session.read",
        "browser.read",
        async ({ sessionClient }) => await sessionClient.readClipboard(),
      );
      return context.json(result);
    },
  );
}

function browserUploadFileIds(action: BrowserActionRequestValue["action"]): string[] {
  const actions = action.type === "batch" ? action.actions : [action];
  return [
    ...new Set(actions.flatMap((entry) => (entry.type === "upload" ? entry.workspaceFileIds : []))),
  ];
}

/** Resolve Drive authority from the same immutable session authorization that
 * admitted the browser action. Agent-attempt subjects are technical worker
 * identities; their frozen initiating human is the only personal Drive
 * principal. Pure service attempts retain null and can read only ordinary
 * workspace files through the database predicate. */
export function browserFileAuthoritySubjectId(
  grant: AccessGrant,
  authorization: ResolvedSessionAuthorization | null,
): string | null {
  if (!authorization) return grant.principalKind === "agent_attempt" ? null : grant.subjectId;
  return authorization.actor.kind === "agent_attempt"
    ? authorization.actor.initiatingHumanSubjectId
    : authorization.actor.subjectId;
}

/** The batch authority query intentionally omits every unauthorized file. Any
 * omission therefore fails the whole upload before an object-storage URL is
 * minted, including mixed ordinary/Drive mappings and partially authorized
 * batches. */
export function requireAuthorizedBrowserUploadFiles(
  workspaceFileIds: readonly string[],
  authorizedFiles: readonly FileAsset[],
): FileAsset[] {
  const byId = new Map(authorizedFiles.map((file) => [file.id, file]));
  return workspaceFileIds.map((fileId) => {
    const file = byId.get(fileId);
    if (!file) throw new HTTPException(404, { message: "workspace file not found" });
    if (file.status !== "ready") {
      throw new HTTPException(409, { message: "workspace file is not ready" });
    }
    return file;
  });
}

/** Stages upload files under the names they were given, in any script, so
 * the page sees `Rørføring – rev A (2).pdf` rather than an ASCII stand-in. A
 * controller from before such names refuses the whole request as invalid; it
 * gets the ASCII names it has always accepted instead. */
export async function stageBrowserUploadFiles(
  stage: (files: BrowserWorkspaceFileAuthority[]) => Promise<unknown>,
  uploads: readonly {
    filename: string;
    safeFilename: string;
    authority: Omit<BrowserWorkspaceFileAuthority, "safeFilename">;
  }[],
): Promise<void> {
  const named = uploads.map((upload) => ({
    ...upload.authority,
    safeFilename: browserUploadFilename(upload.filename, upload.safeFilename),
  }));
  try {
    await stage(named);
  } catch (error) {
    const ascii = uploads.map((upload) => ({
      ...upload.authority,
      safeFilename: asciiUploadFilename(upload.safeFilename),
    }));
    const refusedAsInvalid =
      error instanceof BrowserControlRequestError &&
      error.status === 400 &&
      error.error.code === "invalid_action";
    if (
      !refusedAsInvalid ||
      ascii.every((file, index) => file.safeFilename === named[index]!.safeFilename)
    ) {
      throw error;
    }
    await stage(ascii);
  }
}

/** The file's own name as one portable path segment: path separators,
 * control characters and characters Windows forbids become `_`, and a
 * trailing dot or space, which Windows drops, is removed. Letters of every
 * script stay. A name that cannot be kept falls back to its ASCII form. */
export function browserUploadFilename(filename: string, safeFilename: string): string {
  let name = filename
    .normalize("NFC")
    .replace(/[\u0000-\u001f\u007f/\\<>:"|?*]+/gu, "_")
    .replace(/\s+/gu, " ")
    .trim()
    .replace(/[. ]+$/u, "");
  const encoder = new TextEncoder();
  const characters = [...name].slice(0, 240);
  while (encoder.encode(characters.join("")).byteLength > 240) characters.pop();
  name = characters
    .join("")
    .trimEnd()
    .replace(/[. ]+$/u, "");
  return isPortableUploadFilename(name) ? name : asciiUploadFilename(safeFilename);
}

function asciiUploadFilename(value: string): string {
  const normalized = value
    .trim()
    .replace(/[/\\]/gu, "_")
    .replace(/[^A-Za-z0-9._ -]+/gu, "_")
    .replace(/\s+/gu, " ")
    .trim()
    .slice(0, 240);
  return normalized && normalized !== "." && normalized !== ".." ? normalized : "file";
}

function browserUploadSha256(value: string | null): string | null {
  return value && /^[0-9a-f]{64}$/u.test(value) ? value : null;
}
