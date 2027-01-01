import { expect, test } from "bun:test";
import * as contracts from "../src/index";
import { ACTION_CATALOG } from "../src/app-action-catalog.gen";
import {
  APP_ACTION_SAME_PATH_READS,
  appActionCurrentValueReadPlan,
} from "../src/app-action-current-values";
import { appActionChangeKind } from "../src/app-actions";

// Every app action update either reads its current values for its
// approval, or is listed here with why it doesn't. A new update fails this
// test until someone decides which.

/** The server reads their current values from its own records when it words the card. */
const READ_FROM_RECORDS = [
  "updateAgent",
  "updateAutomationTemplate",
  "updateBotTemplate",
  "updateChannel",
  "updateScheduledTask",
];
/** The read answers with fields of the same names in another shape: a diff would show changes that aren't. */
const SHAPE_DIFFERS = [
  "replacePersonalGitHubRepositorySelections",
  // The read answers { setup: { choice, revision, … } }; the update sends { expectedRevision, choice }.
  "updateAgentSetup",
  "updateCompanyProfile",
  "updateGitHubActionPolicy",
  "updateOpenGeniSlackChannelRoutes",
  "updateSessionAgent",
  "updateSessionToolPolicy",
];
/** The read needs query parameters the update doesn't carry. */
const READ_NEEDS_QUERY = ["updateSessionMcpToolPermissions"];
/** A person's own unsent text: never an approval worth a diff. */
const DRAFTS = ["saveComposerDraft", "saveNewSessionDraft"];
/** The read's answer has no schema to check the update's fields against. */
const READ_UNTYPED = [
  "PATCH /v1/organizations/:organizationId/agents/:agentId",
  "PATCH /v1/workspaces/:workspaceId/codex/source",
  "PUT /v1/organizations/:organizationId/console/member-roles",
  "PUT /v1/organizations/:scopeId/model-connections/:kind/:connectionId/access",
  "PUT /v1/workspaces/:scopeId/model-connections/:kind/:connectionId/access",
  "PUT /v1/workspaces/:workspaceId/credential-profile",
  "PUT /v1/workspaces/:workspaceId/sessions/:sessionId/credential-profile",
  "PUT /v1/workspaces/:workspaceId/slack-task-policy",
  "PUT /v1/workspaces/:workspaceId/vaults/:vaultId/items/:itemId/approval",
  "updateWorkspaceModelAccessPolicy",
];
/** No read of the one record it changes: only a list, or nothing. */
const NO_RECORD_READ = [
  "changeMachineAudience",
  "configureIntegrationFacet",
  "createSessionShareLink",
  "defineSiteDataCollection",
  "defineSiteSqlQuery",
  "editQueueItem",
  "ensureWorkspace",
  "grantSessionWorkspaceAccess",
  "heartbeatSessionRealtime",
  "PATCH /v1/organizations/:organizationId/codex/accounts/:accountId",
  "PATCH /v1/organizations/:organizationId/codex/accounts/:accountId/allocator",
  "PATCH /v1/organizations/:organizationId/codex/accounts/:accountId/extra-credits",
  "PATCH /v1/organizations/:organizationId/codex/settings",
  "PATCH /v1/organizations/:organizationId/sso/microsoft",
  "PATCH /v1/workspaces/:workspaceId/codex/accounts/:accountId/extra-credits",
  "PATCH /v1/workspaces/:workspaceId/published-artifacts/:artifactId/publication/reports/:reportId",
  "PUT /v1/organizations/:organizationId/agents/:agentId/draft",
  "PUT /v1/organizations/:organizationId/agents/by-key/:key/apply",
  "PUT /v1/workspaces/:workspaceId/integrations/teams/bot",
  "PUT /v1/workspaces/:workspaceId/integrations/teams/reach",
  "PUT /v1/workspaces/:workspaceId/members/external/:memberSource/:memberExternalId/allowance",
  "PUT /v1/workspaces/:workspaceId/published-artifacts/:artifactId/publication",
  "PUT /v1/workspaces/:workspaceId/published-artifacts/:artifactId/syncs/:syncId/subscription",
  "PUT /v1/workspaces/:workspaceId/published-artifacts/:siteId/session-access/:sessionId",
  "PUT /v1/workspaces/:workspaceId/sessions/:sessionId/vault-policy",
  "PUT /v1/workspaces/external/:workspaceSource/:workspaceExternalId/members/:subjectId/allowance",
  "PUT /v1/workspaces/external/:workspaceSource/:workspaceExternalId/members/external/:memberSource/:memberExternalId/allowance",
  "putAgentSlackAvailability",
  "putOrganizationWorkspaceMember",
  "renameAntigravityAccount",
  "renameClaudeSubscriptionAccount",
  "renameCodexAccount",
  "renameCursorAccount",
  "renameOrganizationClaudeSubscriptionAccount",
  "renameOrganizationSuperGrokAccount",
  "renameSuperGrokAccount",
  "reorderChannels",
  "saveGoogleDriveFacetSource",
  "setAntigravityAccountAllocator",
  "setAtlassianLifecycle",
  "setClaudeSubscriptionAccountAllocator",
  "setClaudeSubscriptionRotationSettings",
  "setCodexAccountAllocator",
  "setCodexRotationSettings",
  "setCursorAccountAllocator",
  "setMemberAllowance",
  "setOrganizationApiIntegrationHere",
  "setOrganizationClaudeSubscriptionAccountAllocator",
  "setOrganizationClaudeSubscriptionRotationSettings",
  "setOrganizationCompatibleEndpointModelListPrice",
  "setOrganizationCompatibleEndpointModelReasoning",
  "setOrganizationDeploymentModelListPrice",
  "setOrganizationProviderCustomModelDefinition",
  "setOrganizationProviderCustomModelListPrice",
  "setOrganizationSuperGrokAccountAllocator",
  "setOrganizationSuperGrokRotationSettings",
  "setSuperGrokAccountAllocator",
  "setSuperGrokRotationSettings",
  "setWorkspaceCustomModelDefinition",
  "setWorkspaceDefaultRig",
  "setWorkspaceModelKeyListPrice",
  "transitionGoogleDriveLifecycle",
  "updateAppSync",
  "updateArtifactPin",
  "updateConsoleWorkspace",
  "updateEditableArtifactVisibility",
  "updateExternalIdentityMembership",
  "updateExternalWorkspaceMember",
  "updateFileReach",
  "updateFileVisibility",
  "updateInboxItem",
  "updateMachineAgent",
  "updateMachineOperationPolicy",
  "updateMachineReach",
  "updateMcpTrustedIssuer",
  "updateOpenGeniSlackAgent",
  "updateOrganizationAnthropicApiKey",
  "updateOrganizationMcpConnection",
  "updateOrganizationMember",
  "updateOrganizationName",
  "updateOrganizationWorkspaceSettings",
  "updateRigReach",
  "updateSessionChannel",
  "updateSessionMcpApprovalPolicy",
  "updateSessionRetention",
  "updateSessionSkills",
  "updateSessionVisibility",
  "updateSiteProject",
  "updateSiteSidebarState",
  "updateSkillReach",
  "updateVideoGenerationPolicy",
  // Its identity is one entry of the read's `identities` list.
  "updateWorkspaceCloudIdentity",
  "updateWorkspaceMember",
];

const pathParameters = (path: string) =>
  Object.fromEntries(
    [...path.matchAll(/:([A-Za-z][A-Za-z0-9]*)/g)].map((match) => [match[1]!, "id"]),
  );
// Bodies that reach each kind of read: a field, sidebar options, a connector default.
const BODIES = [
  { name: "x" },
  { scope: "personal", changes: [{ op: "options", appsPlacement: "section" }] },
  { connectionId: "c", target: "default", permission: "ask" },
];
const paired = (id: string, path: string) =>
  BODIES.some((body) =>
    appActionCurrentValueReadPlan({ id, pathParameters: pathParameters(path), body }),
  );

test("every app action update reads its current values, or says why not", () => {
  const unlisted: string[] = [];
  const listedButPaired: string[] = [];
  const reasons = new Map<string, string>();
  for (const [reason, ids] of Object.entries({
    READ_FROM_RECORDS,
    SHAPE_DIFFERS,
    READ_NEEDS_QUERY,
    DRAFTS,
    READ_UNTYPED,
    NO_RECORD_READ,
  }))
    for (const id of ids) {
      expect(reasons.has(id)).toBe(false);
      reasons.set(id, reason);
    }
  const updates = new Set<string>();
  for (const entry of ACTION_CATALOG) {
    if (appActionChangeKind({ id: entry.id, body: { x: 1 } }) !== "update") continue;
    updates.add(entry.id);
    const reads = paired(entry.id, entry.path);
    // A read that could carry a secret is never made; neither is a browser-only one.
    const never = (entry.secretFields?.length ?? 0) > 0 || entry.browserOnly !== undefined;
    if (reads && (never || reasons.has(entry.id))) listedButPaired.push(entry.id);
    if (!reads && !never && !reasons.has(entry.id)) unlisted.push(entry.id);
  }
  expect(unlisted).toEqual([]);
  expect(listedButPaired).toEqual([]);
  // Every listed one is an update that exists.
  expect([...reasons.keys()].filter((id) => !updates.has(id))).toEqual([]);
  expect([...APP_ACTION_SAME_PATH_READS].filter((id) => !updates.has(id))).toEqual([]);
});

type Schema = { shape?: Record<string, Schema>; _zod?: { def?: Record<string, unknown> } };

/** The schema a wrapper holds: a pipe's typed side (a preprocess's output, a transform's input). */
function unwrapped(schema: Schema | undefined): Schema | undefined {
  const def = schema?._zod?.def;
  if (!def) return undefined;
  if (def.type === "pipe") {
    const input = def.in as Schema | undefined;
    return input?._zod?.def?.type === "transform" ? (def.out as Schema) : input;
  }
  return (def.innerType ?? def.schema) as Schema | undefined;
}

/** A schema's object shape, through optional, nullable, default and pipe wrappers. */
function shapeOf(schema: unknown): Record<string, Schema> | undefined {
  let at = schema as Schema | undefined;
  for (let step = 0; step < 8 && at; step++) {
    if (at.shape) return at.shape;
    const def = at._zod?.def;
    // A union reads as all its options' fields.
    if (Array.isArray(def?.options))
      return Object.assign({}, ...(def.options as Schema[]).map((option) => shapeOf(option) ?? {}));
    const inner = unwrapped(at);
    if (inner) at = inner;
    else if (typeof def?.getter === "function") at = (def.getter as () => Schema)();
    else return undefined;
  }
  return undefined;
}

/** What a field holds, as JSON: string, number, boolean, object, or an array of one of them. */
function jsonKind(schema: Schema | undefined, depth = 0): string {
  const def = schema?._zod?.def;
  if (!def || depth > 8) return "unknown";
  const inner = unwrapped(schema);
  if (inner) return jsonKind(inner, depth + 1);
  switch (def.type) {
    case "string":
    case "enum":
      return "string";
    case "literal": {
      const values = def.values as unknown[] | undefined;
      return typeof values?.[0];
    }
    case "number":
    case "int":
      return "number";
    case "boolean":
      return "boolean";
    case "array":
      return `array of ${jsonKind(def.element as Schema | undefined, depth + 1)}`;
    case "object":
    case "record":
      return "object";
    default:
      return String(def.type);
  }
}

test("each paired read answers with the fields an update sends in the same kind", () => {
  const schemas = contracts as unknown as Record<string, unknown>;
  const differs: string[] = [];
  const unchecked: string[] = [];
  for (const id of APP_ACTION_SAME_PATH_READS) {
    const update = ACTION_CATALOG.find((entry) => entry.id === id)!;
    const plan = BODIES.map((body) =>
      appActionCurrentValueReadPlan({ id, pathParameters: pathParameters(update.path), body }),
    ).find(Boolean);
    const read = ACTION_CATALOG.find((entry) => entry.id === plan?.arguments.id);
    const request = update.request.map((name) => shapeOf(schemas[name])).find(Boolean);
    const answers = (read?.response ?? [])
      .map((name) => shapeOf(schemas[name]))
      .filter((shape): shape is Record<string, Schema> => shape !== undefined);
    if (!request || answers.length === 0) {
      unchecked.push(id);
      continue;
    }
    // The record the read answers with: the answer itself, or its one record.
    const answer = Object.assign({}, ...answers) as Record<string, Schema>;
    const records = [answer, ...Object.values(answer).map((field) => shapeOf(field) ?? {})];
    for (const [name, field] of Object.entries(request)) {
      const kinds = records.filter((record) => Object.hasOwn(record, name));
      if (kinds.length === 0) continue;
      const sent = jsonKind(field);
      if (!kinds.some((record) => jsonKind(record[name]) === sent))
        differs.push(`${id}.${name}: sends ${sent}, reads ${jsonKind(kinds[0]![name])}`);
    }
  }
  expect(differs).toEqual([]);
  expect(unchecked).toEqual([]);
});
