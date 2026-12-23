import { fileOwnerContextForAccess } from "../domain/file-owner";
import { withSessionRlsActorContext } from "@opengeni/db";
import {
  NewSessionDraft,
  SaveNewSessionDraftRequest,
  type AccessGrant,
  type NewSessionDraft as NewSessionDraftValue,
  type RepositoryResourceRef,
} from "@opengeni/contracts";
import {
  getNewSessionDraftInTransaction,
  getEnrollment,
  getRig,
  getSandbox,
  NewSessionDraftAccessError,
  newSessionDraftModelProvided,
  newSessionDraftSelectedProjectChannelId,
  newSessionDraftToolsProvided,
  newSessionSelectionHistory,
  publicNewSessionDraftOptions,
  requireFileForSubject,
  saveNewSessionDraftInTransaction,
  withWorkspaceSubjectRls,
} from "@opengeni/db";
import { HTTPException } from "hono/http-exception";
import type { AppDependencies } from "../dependencies";
import { settingsWithEnabledCapabilityMcpServers } from "../domain/capabilities/runtime-servers";
import {
  isAuthoritativeGitHubRepositorySelectionError,
  normalizeResources,
  validateFileResources,
  validateGitHubRepositorySelection,
  validateToolRefs,
} from "../domain/resources";
import { hasVerifiedOwningUserAuthorization, type AccessGrantAuthorization } from "../access";
import {
  assertConfiguredModel,
  assertWorkspaceModelPolicyAllows,
} from "../domain/sessions/model-policy";
import {
  resolveCallerWorkspaceModelSelections,
  resolveDefaultSessionModel,
  workspaceCatalogListsModel,
} from "../default-session-model";
import { canonicalizeConfiguredModelId, type Settings } from "@opengeni/config";
import { prepareDraftModel } from "./draft-model-preparation";

type NewSessionDraftDependencies = Pick<AppDependencies, "settings" | "db" | "objectStorage">;

function hasOwn(value: unknown, key: string): boolean {
  return typeof value === "object" && value !== null && Object.hasOwn(value, key);
}

function mapNewSessionDraft(
  row: Awaited<ReturnType<typeof getNewSessionDraftInTransaction>>,
): NewSessionDraftValue | null {
  if (!row) return null;
  const selectedProjectChannelId = newSessionDraftSelectedProjectChannelId(row);
  return NewSessionDraft.parse({
    revision: row.revision,
    text: row.text,
    resources: row.resources,
    tools: newSessionDraftToolsProvided(row) ? row.tools : [],
    toolsProvided: newSessionDraftToolsProvided(row),
    model: row.model,
    reasoningEffort: row.reasoningEffort,
    latencyMode: row.latencyMode,
    ...(newSessionDraftModelProvided(row) !== undefined
      ? { modelProvided: newSessionDraftModelProvided(row) }
      : {}),
    ...(selectedProjectChannelId !== undefined ? { selectedProjectChannelId } : {}),
    options: publicNewSessionDraftOptions(row),
    selectionHistory: newSessionSelectionHistory(row),
    updatedAt: row.updatedAt.toISOString(),
  });
}

/**
 * Whether a stored draft's model policy was the person's choice. A row written
 * before the marker existed (or by an older client) counts as a choice unless
 * it is exactly the deployment default policy (model, reasoning, standard
 * speed), which is what an untouched composer used to save.
 */
export function draftModelProvided(
  settings: Settings,
  draft: Pick<NewSessionDraftValue, "model" | "reasoningEffort" | "latencyMode" | "modelProvided">,
): boolean {
  if (draft.modelProvided !== undefined) return draft.modelProvided;
  return !(
    canonicalizeConfiguredModelId(settings, draft.model) ===
      canonicalizeConfiguredModelId(settings, settings.openaiModel) &&
    draft.reasoningEffort === settings.openaiReasoningEffort &&
    draft.latencyMode === "standard"
  );
}

/** The resolved new-chat default for this actor and workspace. */
async function actorDefaultModel(
  deps: Pick<NewSessionDraftDependencies, "db" | "settings">,
  grant: AccessGrant,
  workspaceId: string,
) {
  return await resolveDefaultSessionModel(deps.db, deps.settings, {
    accountId: grant.accountId,
    workspaceId,
    subjectId: grant.subjectId,
  });
}

/**
 * False only when this workspace's catalog demonstrably no longer lists the
 * model. A catalog read failure is not proof of removal, so it keeps the
 * saved choice.
 */
async function workspaceCatalogMayHaveModel(
  deps: Pick<NewSessionDraftDependencies, "db" | "settings">,
  grant: AccessGrant,
  workspaceId: string,
  modelId: string,
): Promise<boolean> {
  try {
    const selections = await resolveCallerWorkspaceModelSelections(deps.db, deps.settings, {
      accountId: grant.accountId,
      workspaceId,
      subjectId: grant.subjectId,
    });
    return workspaceCatalogListsModel(
      selections,
      canonicalizeConfiguredModelId(deps.settings, modelId),
    );
  } catch {
    return true;
  }
}

type NewSessionDraftReadOptions = {
  /**
   * Project a draft that follows the default onto today's resolved default.
   * Callers that only reuse a chosen model (Slack defaults) skip the
   * resolution; session creation resolves the default itself.
   */
  projectDefaultModel?: boolean;
};

async function hydrateNewSessionDraft(
  deps: Pick<NewSessionDraftDependencies, "db" | "settings">,
  grant: AccessGrant,
  workspaceId: string,
  row: Awaited<ReturnType<typeof getNewSessionDraftInTransaction>>,
  readOptions: NewSessionDraftReadOptions = {},
): Promise<NewSessionDraftValue | null> {
  if (!row) return null;
  const stored = mapNewSessionDraft(row);
  if (!stored) return null;
  // A draft that follows the default is projected onto today's default, so a
  // later subscription connect or credit purchase replaces an untouched free
  // model. The stored row is unchanged until the person saves again.
  let modelProvided = draftModelProvided(deps.settings, stored);
  if (
    modelProvided &&
    readOptions.projectDefaultModel !== false &&
    !(await workspaceCatalogMayHaveModel(deps, grant, workspaceId, stored.model))
  ) {
    // The saved choice left this workspace's catalog (a removed provider or a
    // retired model). A new chat must not start on a model that cannot run, so
    // the draft follows today's default until the person picks again. A model
    // that is listed but temporarily unavailable keeps the person's choice.
    modelProvided = false;
  }
  let mapped: NewSessionDraftValue = { ...stored, modelProvided };
  if (!modelProvided && readOptions.projectDefaultModel !== false) {
    const resolved = await actorDefaultModel(deps, grant, workspaceId);
    mapped = {
      ...mapped,
      model: resolved.model,
      reasoningEffort: resolved.reasoningEffort,
      latencyMode: resolved.model === stored.model ? stored.latencyMode : "standard",
    };
  }
  const runtimeSettings = await settingsWithEnabledCapabilityMcpServers(
    deps.db,
    workspaceId,
    deps.settings,
    { subjectId: grant.subjectId },
  );
  const resources = [] as NewSessionDraftValue["resources"];
  for (const resource of mapped.resources) {
    if (resource.kind === "repository") {
      try {
        await validateGitHubRepositorySelection(deps.db, workspaceId, [resource]);
        resources.push(resource);
      } catch (error) {
        if (isAuthoritativeGitHubRepositorySelectionError(error)) {
          // Repository authorization can be revoked after the draft was saved.
          // The next form must not present the stale identity as selectable.
          continue;
        }
        // A catalog/database outage is not proof that a repository was revoked.
        // Preserve the resource so a later retry cannot autosave its deletion.
        resources.push(resource);
      }
      continue;
    }
    try {
      const file = await requireFileForSubject(deps.db, {
        accountId: grant.accountId,
        workspaceId,
        subjectId: grant.subjectId,
        fileId: resource.fileId,
      });
      if (file.status === "ready") resources.push(resource);
    } catch {
      // Missing, foreign, failed, and pending files are stale draft state.
    }
  }

  const options = { ...mapped.options };
  if (options.rigId) {
    const rig = await getRig(deps.db, { ...grant, workspaceId }, options.rigId);
    if (!rig?.activeVersion) delete options.rigId;
  }
  if (options.targetSandboxId) {
    // The person's own view of the workspace, as creating the chat checks it:
    // an organization machine, or their own one, can live in another workspace.
    // Its enrollment lives there too.
    const sandbox = await getSandbox(deps.db, { ...grant, workspaceId }, options.targetSandboxId);
    const enrollment = sandbox?.enrollmentId
      ? await getEnrollment(deps.db, sandbox.workspaceId, sandbox.enrollmentId)
      : null;
    if (
      !sandbox ||
      sandbox.kind !== "selfhosted" ||
      !enrollment ||
      enrollment.status !== "active"
    ) {
      delete options.targetSandboxId;
      delete options.workingDir;
      delete options.sandboxBackend;
    }
  }

  let tools: NewSessionDraftValue["tools"] = [];
  if (mapped.toolsProvided) {
    try {
      tools = validateToolRefs(mapped.tools, runtimeSettings);
    } catch {
      // A revoked/disabled MCP selection is removed while explicitness remains
      // true, so an explicit empty policy cannot silently widen to defaults.
      tools = mapped.tools.filter((tool) => {
        try {
          validateToolRefs([tool], runtimeSettings);
          return true;
        } catch {
          return false;
        }
      });
    }
  }
  return {
    ...mapped,
    resources,
    tools,
    options,
  };
}

/** Read the authenticated actor's server-authoritative pre-session composer state. */
async function getActorNewSessionDraftInFileScope(
  deps: Pick<NewSessionDraftDependencies, "settings" | "db">,
  grant: AccessGrant,
  workspaceId: string,
  readOptions: NewSessionDraftReadOptions = {},
): Promise<NewSessionDraftValue> {
  const row = await withWorkspaceSubjectRls(deps.db, workspaceId, grant.subjectId, (scoped) =>
    getNewSessionDraftInTransaction(scoped, {
      workspaceId,
      subjectId: grant.subjectId,
    }),
  );
  const hydrated = await hydrateNewSessionDraft(deps, grant, workspaceId, row, readOptions);
  if (hydrated) return hydrated;
  const resolved =
    readOptions.projectDefaultModel === false
      ? { model: deps.settings.openaiModel, reasoningEffort: deps.settings.openaiReasoningEffort }
      : await actorDefaultModel(deps, grant, workspaceId);
  return {
    revision: 0,
    text: "",
    resources: [],
    tools: [],
    toolsProvided: false,
    model: resolved.model,
    reasoningEffort: resolved.reasoningEffort,
    latencyMode: "standard",
    modelProvided: false,
    options: {},
    selectionHistory: { projects: [] },
    updatedAt: null,
  };
}

/**
 * Validate and save one exact actor-private draft revision. Create-time-only
 * checks (live machine target, rig/variable-set state, and permission
 * delegation) intentionally remain in createSessionForRequest: a recoverable
 * draft may represent incomplete options, while no invalid option can become a
 * session without passing that single canonical create boundary.
 */
async function saveActorNewSessionDraftInFileScope(
  deps: NewSessionDraftDependencies,
  grant: AccessGrant,
  workspaceId: string,
  rawInput: unknown,
  /**
   * `AccessGrantAuthorization.canonicalManagedHumanSession` — did this request
   * authenticate as the canonical managed cookie that owns `grant.subjectId`?
   * Defaults to false so every caller that has not proven it fails closed onto
   * the historical bare-membership fence.
   */
  canonicalManagedHumanSession = false,
  externalAuthorization?: AccessGrantAuthorization,
): Promise<NewSessionDraftValue> {
  const input = SaveNewSessionDraftRequest.parse(rawInput);
  // The pre-marker client contract required `tools` and had no
  // `toolsProvided`. Its array—including []—was the user's complete selection.
  // Do this presence check before Zod's default turns the missing marker into
  // false, preserving old-client → new-server intent safely.
  const toolsProvided = hasOwn(rawInput, "toolsProvided") ? input.toolsProvided : true;
  const runtimeSettings = await settingsWithEnabledCapabilityMcpServers(
    deps.db,
    workspaceId,
    deps.settings,
    { subjectId: grant.subjectId },
  );
  const resources = normalizeResources(input.resources);
  const tools = toolsProvided ? validateToolRefs(input.tools, runtimeSettings) : [];
  await validateGitHubRepositorySelection(deps.db, workspaceId, resources);
  if (resources.some((resource) => resource.kind === "file") && !deps.objectStorage) {
    throw new HTTPException(503, {
      message: "object storage is not configured",
    });
  }
  await validateFileResources(
    deps.db,
    grant.accountId,
    workspaceId,
    grant.subjectId,
    resources,
    externalAuthorization
      ? await fileOwnerContextForAccess(deps, externalAuthorization, "sessions:create")
      : undefined,
  );
  assertConfiguredModel(deps.settings, input.model);
  await assertWorkspaceModelPolicyAllows(deps.db, deps.settings, workspaceId, input.model);

  try {
    const saved = await withWorkspaceSubjectRls(deps.db, workspaceId, grant.subjectId, (scoped) =>
      scoped.transaction((tx) =>
        saveNewSessionDraftInTransaction(tx as unknown as typeof scoped, {
          accountId: grant.accountId,
          workspaceId,
          subjectId: grant.subjectId,
          expectedRevision: input.expectedRevision,
          text: input.text,
          resources,
          tools,
          toolsProvided,
          model: input.model,
          reasoningEffort: input.reasoningEffort,
          latencyMode: input.latencyMode,
          ...(input.modelProvided !== undefined ? { modelProvided: input.modelProvided } : {}),
          ...(input.selectedProjectChannelId !== undefined
            ? { selectedProjectChannelId: input.selectedProjectChannelId }
            : {}),
          options: input.options,
          // Only managed people are removed through removeWorkspaceMember().
          // API keys and delegated service actors (for example the first-party
          // worker MCP principal) legitimately have no workspace_memberships
          // row, so they must not be rejected by the human-removal fence.
          requireWorkspaceMembership: grant.subjectId.startsWith("user:"),
          // A managed human's own personal workspace has no membership row at
          // all, so the human-removal fence above must fall back to the
          // organization-membership pointer for them — and only for the
          // verified owning-user authorization for this exact grant.
          personalWorkspaceOwnerException:
            canonicalManagedHumanSession ||
            (externalAuthorization?.grant === grant &&
              hasVerifiedOwningUserAuthorization(externalAuthorization)),
        }),
      ),
    );
    // Report the same model-policy marker a read of this row reports, so the
    // save response and the next GET agree for old and new clients alike.
    const mapped = mapNewSessionDraft(saved)!;
    return { ...mapped, modelProvided: draftModelProvided(deps.settings, mapped) };
  } catch (error) {
    if (error instanceof NewSessionDraftAccessError) {
      throw new HTTPException(403, { message: error.message });
    }
    throw error;
  }
}

export async function getActorNewSessionDraft(
  deps: Parameters<typeof getActorNewSessionDraftInFileScope>[0],
  grant: AccessGrant,
  workspaceId: string,
  authorization?: AccessGrantAuthorization,
  readOptions: NewSessionDraftReadOptions = {},
): Promise<NewSessionDraftValue> {
  const actor = authorization
    ? await fileOwnerContextForAccess(deps, authorization, "sessions:read")
    : { subjectId: grant.subjectId, privateFileOwnerSubjectId: null };
  return withSessionRlsActorContext(actor, () =>
    getActorNewSessionDraftInFileScope(deps, grant, workspaceId, readOptions),
  );
}
export async function saveActorNewSessionDraft(
  ...args: Parameters<typeof saveActorNewSessionDraftInFileScope>
): Promise<NewSessionDraftValue> {
  const [deps, grant, workspaceId, , , authorization] = args;
  const actor = authorization
    ? await fileOwnerContextForAccess(deps, authorization, "sessions:create")
    : { subjectId: grant.subjectId, privateFileOwnerSubjectId: null };
  const saved = await withSessionRlsActorContext(actor, () =>
    saveActorNewSessionDraftInFileScope(...args),
  );
  prepareDraftModel(
    deps,
    { accountId: grant.accountId, workspaceId, subjectId: grant.subjectId },
    saved,
  );
  return saved;
}

/**
 * The model policy the person explicitly chose in the website composer, or an
 * empty object when their draft follows the default.
 *
 * Connectors, Variable Sets, Sandbox Environment and compute target in the
 * draft are the person's last explicit narrowing of one website chat, so
 * surfaces that start work without the composer (Slack) resolve those from
 * workspace defaults instead of silently inheriting that narrowing.
 */
export async function getActorNewSessionModelChoice(
  deps: Parameters<typeof getActorNewSessionDraft>[0],
  grant: AccessGrant,
  workspaceId: string,
): Promise<
  Pick<NewSessionDraftValue, "model" | "reasoningEffort" | "latencyMode"> | Record<string, never>
> {
  return (await getActorNewSessionStartChoices(deps, grant, workspaceId)).modelChoice;
}

/**
 * What a chat started without the composer (Slack) takes from the person's
 * new-chat form, read once: the model policy they explicitly chose (empty when
 * the form follows the default) and the repositories in the form, in form
 * order. The repositories are exactly what a new chat in the app would start
 * with now: after each chat starts, the form keeps its repositories for the
 * next one. Hydration has already dropped repositories whose authorization
 * was revoked; callers still check them against what they may attach.
 */
export async function getActorNewSessionStartChoices(
  deps: Parameters<typeof getActorNewSessionDraft>[0],
  grant: AccessGrant,
  workspaceId: string,
): Promise<{
  modelChoice:
    | Pick<NewSessionDraftValue, "model" | "reasoningEffort" | "latencyMode">
    | Record<string, never>;
  repositories: RepositoryResourceRef[];
}> {
  // A draft that follows the default is not projected here; session creation
  // resolves the default itself, once.
  const draft = await getActorNewSessionDraft(deps, grant, workspaceId, undefined, {
    projectDefaultModel: false,
  });
  return {
    modelChoice:
      draft.revision > 0 && draft.modelProvided === true
        ? {
            model: draft.model,
            reasoningEffort: draft.reasoningEffort,
            latencyMode: draft.latencyMode,
          }
        : {},
    repositories: draft.resources.filter(
      (resource): resource is RepositoryResourceRef => resource.kind === "repository",
    ),
  };
}
