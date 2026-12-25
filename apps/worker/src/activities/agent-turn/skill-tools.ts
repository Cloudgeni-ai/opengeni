import { createHash } from "node:crypto";
import { modelToolOutputInlineMaxBytes } from "@opengeni/codex";
import type { Settings } from "@opengeni/config";
import type { SkillActor, SkillScope, SkillWriteReceipt } from "@opengeni/contracts";
import {
  type LearningRefusal,
  withLearningRefusalMeta,
} from "@opengeni/contracts/learning-refusal";
import {
  assertSkillReadAttempt,
  classifyLearningRefusal,
  getActiveSessionFunctionToolResults,
  learningSaveCorrection,
  skillReviewResolution,
  installPortableSkill,
  replayPortableSkillInstall,
  listSkillDescriptors,
  SkillLifecycleRefusedError,
  type Database,
  type InstallPortableSkillInput,
  type SkillReadContext,
} from "@opengeni/db";
import {
  createGitHubSkillSourceClient,
  createPublicSkillSearchClient,
  PublicSkillSourcesDisabledError,
  portableSkillCapabilityId,
  portableSkillPluginKey,
  readSkill,
  requirePublicSkillSources,
  resolveSkillImport,
  saveSkill,
  removeSkill,
} from "@opengeni/core";
import {
  buildPortableSkillArtifact,
  loadSkillLibrarySkill,
  skillArtifactContentSha256,
  skillLibraryRepositoryUrl,
  type SkillTextFile,
} from "@opengeni/runtime/skill-library";
import type { RuntimeSkillArtifact } from "@opengeni/runtime";
import {
  createSkillReadAttemptToolDefinition,
  SKILL_READ_TOOL_NAME,
  type SelectedSkillReadContent,
  type SkillReadContent,
  type SkillReadObservation,
  type SkillReadOrigin,
  unavailableSkillError,
} from "./skill-read";
import { createSkillSearchAttemptToolDefinition } from "./skill-search";
import { createSkillSaveAttemptToolDefinition, type SkillSaveRequest } from "./skill-save";
import { createSkillInstallAttemptToolDefinition } from "./skill-install";
import { createSkillRemoveAttemptToolDefinition } from "./skill-remove";
import {
  createSkillCheckoutAttemptToolDefinition,
  createSkillPublishAttemptToolDefinition,
  type SkillCheckoutObservation,
} from "./skill-checkout";
import type { SkillFileSystem } from "./skill-transfer";
import type { AttemptToolDefinition } from "@opengeni/codemode";

const TELL_PERSON =
  "Tell the person in your reply that it was not saved, why, and what would make it work; your other work can continue.";

const TELL_PERSON_IF_ASKED =
  "If the person asked for this change, tell them in your reply that it was not saved and why; your other work can continue.";

/** Plain reasons for the refusals the agent gets and the person isn't shown. */
const NOT_PERMITTED_REASONS: ReadonlyMap<string, string> = new Map([
  [
    "Skill outside accepted learning scope",
    "the Skill belongs to another person or the organization, or this chat can't remove it (in a shared workspace, a private chat removes only personal Skills and a shared chat only workspace Skills; a workspace Skill or the person's own Skill can still be removed on the Skills page by someone who manages Skills)",
  ],
  [
    "Organization Skill changes require organization administration",
    "it is an organization Skill, and only the organization's owners and admins can change those; this turn doesn't work for one",
  ],
  [
    "Skill scope is not available to this chat",
    "no person started this chat, so there is no one to save a personal Skill for",
  ],
  [
    "Agents cannot review Skills or install workspace plugins from personal learning",
    "a private chat can save and edit workspace Skills, but reviewing Skills and installing plugins needs a shared chat",
  ],
]);

/**
 * What a refused Skill change means for the agent, in words it can act on.
 * `refusal` is the same classification the person's timeline notice uses, so
 * the agent's account and the notice agree. A correction the agent can make
 * itself carries no notice and says how to retry.
 */
export function skillRefusalMessage(
  error: SkillLifecycleRefusedError,
  refusal: LearningRefusal | null = null,
): string {
  if (error.code === "40001" || error.code === "23505") {
    return `Nothing was saved: ${error.message}. Read the Skill again for its current revision and scope version, then retry with a new operation ID if the change still applies.`;
  }
  const fix = learningSaveCorrection(error.message);
  switch (fix) {
    case "scope_kept":
      return "Nothing was saved: an edit keeps the Skill's own scope. Retry without scope, with a new operation ID.";
    case "reference_unavailable":
      return "Nothing was saved: this Skill revision or source is unavailable here. Read the Skill again for its current revision and scope version, then retry with a new operation ID if the change still applies.";
    case "evidence_not_shared":
    case "source_not_shared":
    case null:
      break;
    default: {
      const unhandled: never = fix;
      throw new Error(`unhandled learning save correction ${unhandled}`);
    }
  }
  switch (refusal?.reason) {
    case "site_agent":
      return "Nothing was saved under the policy applied to that earlier attempt.";
    case "learning_off":
      return `Nothing was saved. Agent learning for Skills is Off where this change would be saved (this chat's, the workspace's or the person's own setting). Turning it on in Agent learning settings would let you save it. ${TELL_PERSON}`;
    case "not_permitted":
      return `Nothing was saved. This chat isn't allowed to make this Skill change: ${NOT_PERMITTED_REASONS.get(error.message) ?? error.message}. ${TELL_PERSON_IF_ASKED}`;
    default:
      return `Nothing was saved: ${error.message}.`;
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

/**
 * What an authority refusal of a Skill change means for the person, for the
 * timeline notice that tells them it was not saved. Null for refusals that
 * are not a policy decision (a stale edit, invalid files, a transient fence).
 */
export function skillLearningRefusal(
  error: SkillLifecycleRefusedError,
  args: unknown,
): LearningRefusal | null {
  if (error.code !== "42501") return null;
  const requested =
    args && typeof args === "object" ? (args as { skillId?: unknown }).skillId : undefined;
  const skillId = typeof requested === "string" && UUID.test(requested) ? requested : undefined;
  return classifyLearningRefusal({ destination: "skill", message: error.message, skillId });
}

/**
 * The lifecycle rolls a refused change back as a whole, so report it as a
 * definite refusal with its reason, not a failure whose outcome is unknown. An
 * authority refusal also carries the content-free refusal fact in `_meta`,
 * which the model never sees, so the person is told it was not saved.
 */
function withDefiniteSkillRefusals(definition: AttemptToolDefinition): AttemptToolDefinition {
  return {
    ...definition,
    execute: async (args, context) => {
      try {
        return await definition.execute(args, context);
      } catch (error) {
        // The deployment turned public Skill sources off: nothing was sent
        // and nothing was installed, so this is a definite refusal too.
        if (error instanceof PublicSkillSourcesDisabledError) {
          const message =
            "Nothing was installed. Public Skill import (skills.sh and GitHub) is turned off on this deployment. A curated library entry (library:<id>) and Skills saved with skill_save still work. Tell the person.";
          return {
            isError: true,
            content: [{ type: "text" as const, text: message }],
            structuredContent: {
              error: { code: "public_skill_sources_off", message, retryable: false },
            },
          };
        }
        if (!(error instanceof SkillLifecycleRefusedError)) throw error;
        const refusal = skillLearningRefusal(error, args);
        const message = skillRefusalMessage(error, refusal);
        const result = {
          isError: true,
          content: [{ type: "text" as const, text: message }],
          structuredContent: {
            error: { code: "skill_change_refused", message, retryable: error.retryable },
          },
        };
        return refusal ? withLearningRefusalMeta(result, refusal) : result;
      }
    },
  };
}

export function createWorkspaceSkillTools(input: {
  db: Database;
  settings: Settings;
  accountId: string;
  workspaceId: string;
  actor: Extract<SkillActor, { kind: "agent" }>;
  selected: readonly { id: string; artifact: RuntimeSkillArtifact }[];
  filesystem: () => Promise<SkillFileSystem>;
  /** Content-free skill_checkout timing; it never changes a result. */
  observeSkillCheckout?: (observation: SkillCheckoutObservation) => void;
  /** The resolved model's bound, which `settings` does not carry. */
  modelToolOutputTruncationTokens: () => number;
  onSkillReadHistoryLookupFailed?: (error: unknown) => void;
  /** Content-free skill_read telemetry; it never changes a result. */
  skillReadTelemetry?: {
    /** Ids in the Skill index the model sees this turn; null until known. */
    indexedSkillIds: () => ReadonlySet<string> | null;
    observe: (observation: SkillReadObservation) => void;
  };
}) {
  const context = {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
  };
  // Every call proves the attempt and learns whose personal Skills it may read:
  // someone who loses access to the workspace mid-turn is gone from the next call.
  const authorize = async (): Promise<SkillReadContext> => {
    const subjectId = await assertSkillReadAttempt(input.db, { ...context, actor: input.actor });
    return subjectId ? { ...context, subjectId } : context;
  };
  const authorizeWrite = authorize;
  const selected = new Map(input.selected.map((entry) => [entry.id, entry.artifact]));
  const shadowed = sessionShadowedSkillNames(input.selected);
  // Readable Skills that skill_search returned in this attempt.
  const searchedSkillIds = new Set<string>();
  const listAll = async (reader: SkillReadContext) =>
    (await listSkillDescriptors(input.db, reader)).filter(
      (entry) => entry.activationMode === "workspace_managed",
    );
  // The workspace Skills this session sees by name: one that a session Skill
  // shadows stays readable only by its exact id.
  const list = async (reader: SkillReadContext) =>
    withoutSessionShadowedSkills(await listAll(reader), shadowed);
  // Both text reads and inventory resolve through this same authorized source.
  // Selected artifacts have no ledger revision identity; never synthesize one.
  const load = async (
    identifier: string,
    reader: SkillReadContext,
  ): Promise<SkillReadContent | SelectedSkillReadContent> => {
    const exact = selected.get(identifier);
    if (exact) return selectedSkillContent(identifier, exact);
    const all = await listAll(reader);
    const descriptors = withoutSessionShadowedSkills(all, shadowed);
    const exactWorkspace = all.find((entry) => entry.id === identifier);
    const matches = exactWorkspace
      ? [exactWorkspace]
      : descriptors.filter((entry) => entry.title === identifier || entry.stableKey === identifier);
    const selectedMatches = [...selected.entries()].filter(
      ([, artifact]) => artifact.name === identifier,
    );
    if (!exactWorkspace && matches.length + selectedMatches.length > 1)
      throw new Error(
        "Multiple Skills match that name. Use the Skill id from the index or search.",
      );
    if (!matches.length && selectedMatches.length === 1)
      return selectedSkillContent(selectedMatches[0]![0], selectedMatches[0]![1]);
    const match = matches[0];
    // skill_checkout resolves through this reader too, so both return the list.
    if (!match)
      throw unavailableSkillError(identifier, [
        ...descriptors.map((entry) => ({ id: entry.id, name: entry.title })),
        ...[...selected].map(([id, artifact]) => ({ id, name: artifact.name })),
      ]);
    const record = await readSkill(input.db, reader, match.id);
    if (
      !record ||
      record.status !== "active" ||
      !record.activeRevisionId ||
      record.revisionId !== record.activeRevisionId
    )
      throw new Error("Skill is no longer active. Search again for current Skills.");
    return {
      skillId: record.id,
      revisionId: record.activeRevisionId,
      scopeVersion: record.scopeVersion,
      ...(match.installationVersion !== null
        ? { installationVersion: match.installationVersion }
        : {}),
      files: record.files,
      origin: { id: record.id, source: registrySkillSource(record.scope) },
    };
  };
  const withReviewState = async (receipt: SkillWriteReceipt, reader: SkillReadContext) => {
    const reviewResolution = receipt.skillReview
      ? await skillReviewResolution(input.db, reader, receipt.skillReview)
      : undefined;
    return {
      ...receipt,
      ...(reviewResolution ? { reviewResolution } : {}),
    };
  };
  const save = async ({ scope, ...request }: SkillSaveRequest, reader: SkillReadContext) => {
    const artifact = buildPortableSkillArtifact(request.files);
    const base = request.expectedRevisionId
      ? await readSkill(input.db, reader, request.skillId, request.expectedRevisionId)
      : null;
    return withReviewState(
      await saveSkill(input.db, {
        ...context,
        ...request,
        ...(scope
          ? { scope: scope === "personal" ? ("user" as const) : ("workspace" as const) }
          : {}),
        actor: input.actor,
        files: [...artifact.files],
        stableKey: base?.stableKey ?? `authored-${request.skillId.replaceAll("-", "")}`,
      }),
      reader,
    );
  };
  return [
    createSkillRemoveAttemptToolDefinition({
      authorize: authorizeWrite,
      remove: async (request, reader) =>
        withReviewState(
          await removeSkill(input.db, { ...context, ...request, actor: input.actor }),
          reader,
        ),
    }),
    createSkillReadAttemptToolDefinition({
      authorize,
      load,
      inlineMaxBytes: () => modelToolOutputInlineMaxBytes(input.modelToolOutputTruncationTokens()),
      activeHistory: {
        readResults: async () =>
          (
            await getActiveSessionFunctionToolResults(input.db, {
              workspaceId: input.workspaceId,
              sessionId: input.actor.sessionId,
              toolName: SKILL_READ_TOOL_NAME,
            })
          ).map((row) => row.item),
        toolOutputTruncationTokens: input.modelToolOutputTruncationTokens,
        ...(input.onSkillReadHistoryLookupFailed
          ? { onLookupFailed: input.onSkillReadHistoryLookupFailed }
          : {}),
      },
      ...(input.skillReadTelemetry
        ? {
            telemetry: {
              ...input.skillReadTelemetry,
              searched: (id: string) => searchedSkillIds.has(id),
            },
          }
        : {}),
    }),
    createSkillSearchAttemptToolDefinition({
      authorize,
      listWorkspace: async (reader) => [
        ...(await list(reader)).map((entry) => ({
          id: entry.id,
          name: entry.title,
          description: entry.description,
          revisionId: entry.revisionId,
          scopeVersion: entry.scopeVersion,
          ...(entry.installationVersion !== null
            ? { installationVersion: entry.installationVersion }
            : {}),
        })),
        ...input.selected.map((entry) => ({
          id: entry.id,
          name: entry.artifact.name,
          description: entry.artifact.description || entry.artifact.name,
          source: entry.id.startsWith("builtin:") ? ("builtin" as const) : ("session" as const),
        })),
      ],
      publicSearch: createPublicSkillSearchClient(input.settings),
      onWorkspaceHits: (ids) => {
        for (const id of ids) searchedSkillIds.add(id);
      },
    }),
    createSkillSaveAttemptToolDefinition({
      authorize: authorizeWrite,
      save,
      load: async (skillId, revisionId, reader) => {
        const record = await readSkill(input.db, reader, skillId, revisionId);
        if (!record?.revisionId) throw new Error("Skill edit base is unavailable.");
        return { revisionId: record.revisionId, files: record.files };
      },
    }),
    createSkillInstallAttemptToolDefinition({
      authorize: authorizeWrite,
      install: async (request, reader) => {
        const requestIdentity = {
          operation: "skill_install",
          source: request.source,
          expectedInstallationVersion: request.expectedInstallationVersion ?? null,
          reason: request.reason,
          owner: "direct",
        };
        const replay = await replayPortableSkillInstall(input.db, {
          ...context,
          actor: input.actor,
          operationId: request.operationId,
          requestIdentity,
        });
        if (replay) return withReviewState(replay.skillReceipt, reader);
        let source: Omit<InstallPortableSkillInput, "accountId" | "workspaceId" | "subjectId">;
        if (request.source.startsWith("library:")) {
          const loaded = loadSkillLibrarySkill(request.source.slice("library:".length));
          source = {
            capabilityId: `skill:${loaded.entry.id}`,
            pluginKey: `skill/library/${loaded.entry.id}`,
            source: "library",
            sourceUrl: loaded.entry.sourceUrl,
            repositoryUrl: skillLibraryRepositoryUrl(loaded.entry.sourceUrl),
            version: loaded.entry.version,
            sourceCommit: loaded.entry.sourceCommit,
            sourcePath: loaded.entry.relativePath,
            name: loaded.entry.name,
            description: loaded.entry.description,
            contentSha256: loaded.entry.contentSha256,
            totalBytes: loaded.skill.files.reduce(
              (total, file) => total + Buffer.byteLength(file.content),
              0,
            ),
            files: fileMetadata(loaded.skill.files),
            provenance: "platform",
            sourceProvenance: loaded.entry.provenance,
            category: loaded.entry.category,
            tags: [...loaded.entry.tags],
            license: loaded.entry.license,
          };
        } else {
          // Refused before the source is parsed or anything is sent when the
          // deployment turned public Skill sources off.
          requirePublicSkillSources(input.settings);
          const resolved = await resolveSkillImport(
            request.source,
            createGitHubSkillSourceClient(input.settings),
          );
          source = {
            capabilityId: portableSkillCapabilityId(resolved.preview),
            pluginKey: portableSkillPluginKey(resolved.preview),
            source: resolved.preview.source,
            sourceUrl: resolved.preview.sourceUrl,
            repositoryUrl: resolved.preview.repositoryUrl,
            version: resolved.preview.sourceCommit,
            sourceCommit: resolved.preview.sourceCommit,
            sourcePath: resolved.preview.sourcePath,
            name: resolved.preview.name,
            description: resolved.preview.description,
            contentSha256: resolved.preview.contentSha256,
            totalBytes: resolved.preview.totalBytes,
            files: fileMetadata(resolved.files),
          };
        }
        const installed = await installPortableSkill(input.db, {
          ...context,
          ...source,
          subjectId: `service:skill-attempt:${input.actor.attemptId}`,
          skillActor: input.actor,
          skillOperationId: request.operationId,
          skillRequestIdentity: requestIdentity,
          ...(request.expectedInstallationVersion !== undefined
            ? {
                expectedInstallationVersion: request.expectedInstallationVersion,
              }
            : {}),
        });
        return withReviewState(installed.skillReceipt, reader);
      },
    }),
    createSkillCheckoutAttemptToolDefinition({
      authorize,
      filesystem: input.filesystem,
      ...(input.observeSkillCheckout ? { observe: input.observeSkillCheckout } : {}),
      load: async (skill, reader) => {
        const content = await load(skill, reader);
        if (!("skillId" in content))
          return { skillId: skill, revisionId: null, scopeVersion: null, files: content.files };
        return content;
      },
    }),
    createSkillPublishAttemptToolDefinition({
      authorize: authorizeWrite,
      filesystem: input.filesystem,
      save,
    }),
  ].map(withDefiniteSkillRefusals);
}

function registrySkillSource(scope: SkillScope): SkillReadOrigin["source"] {
  return scope === "user" ? "personal" : scope;
}

// Artifacts are immutable, so each digest is computed once per loaded artifact.
const selectedArtifactDigests = new WeakMap<RuntimeSkillArtifact, string | null>();

/**
 * The SHA-256 of a session or bundled Skill's files: its read identity, and
 * the content version that tells the model about an update
 * (docs/prompt-epochs.md). Null when the files cannot be hashed.
 */
export function selectedSkillContentDigest(artifact: RuntimeSkillArtifact): string | null {
  let digest = selectedArtifactDigests.get(artifact);
  if (digest === undefined) {
    try {
      digest = skillArtifactContentSha256(artifact.files);
    } catch {
      // An unhashable artifact still reads; it has no version.
      digest = null;
    }
    selectedArtifactDigests.set(artifact, digest);
  }
  return digest;
}

function selectedSkillContent(
  id: string,
  artifact: RuntimeSkillArtifact,
): SelectedSkillReadContent {
  const digest = selectedSkillContentDigest(artifact);
  return {
    files: artifact.files,
    origin: {
      id,
      source: id.startsWith("builtin:") ? "builtin" : "session",
      ...(digest ? { contentSha256: digest } : {}),
    },
  };
}

function fileMetadata(files: readonly SkillTextFile[]) {
  return files.map((file) => ({
    ...file,
    byteSize: Buffer.byteLength(file.content),
    contentSha256: createHash("sha256").update(file.content, "utf8").digest("hex"),
  }));
}

/**
 * Names of the Skills a session carries itself. The session's creator chose
 * that copy for this conversation, so it shadows a workspace Skill of the same
 * name in the Skill index, skill_search and by-name reads; offering both lets
 * the model pick either one.
 */
export function sessionShadowedSkillNames(
  selected: readonly { id: string; artifact: Pick<RuntimeSkillArtifact, "name"> }[],
): ReadonlySet<string> {
  return new Set(
    selected.filter((entry) => entry.id.startsWith("session:")).map((entry) => entry.artifact.name),
  );
}

/** Workspace Skill descriptors without the ones a session Skill shadows. */
export function withoutSessionShadowedSkills<T extends { title: string }>(
  descriptors: readonly T[],
  shadowed: ReadonlySet<string>,
): T[] {
  return shadowed.size === 0
    ? [...descriptors]
    : descriptors.filter((entry) => !shadowed.has(entry.title));
}
