import { expect, test } from "bun:test";
import {
  WORKSPACE_ACCESS_RUNS,
  workspaceAccessDecision,
} from "@opengeni/contracts/app-action-workspace-access";
import { findAppAction } from "@opengeni/contracts/app-actions";

import { describeAction } from "../src/organization-mcp/catalog-search";

/* Full access in one workspace decides by a request's fields as well as by its
   action. A field that can give access, on an action that otherwise runs, must
   change that decision or stand below with why it needn't. */

/** Names that say who may do, see, use or pay for something. */
const GIVES_ACCESS =
  /permission|polic|visib|shar|scope|access|vault|credential|reach|authorit|grant|toolserver|mcpserver|allowed|audience|public|owner|capabilit|approval|learning|role$|connection|review|personal/i;

const HERE = "00000000-0000-4000-8000-000000000001";

/** What makes a call of these run at all, so that a field can change it. */
const PLAIN: Readonly<Record<string, object>> = {
  sendEvent: { type: "user.message" },
  updateFileReach: { reachWorkspaceIds: [HERE] },
  updateSessionVisibility: { visibility: "private" },
  updateFileVisibility: { visibility: "private" },
  updateWorkspaceArtifactVisibility: { visibility: "private" },
  updateEditableArtifactVisibility: { visibility: "private" },
  updateConnectorToolPermissions: { permission: "block" },
  updateSessionMcpToolPermissions: { permission: "block" },
  updateGitHubActionPolicy: { decision: "block" },
};

/** Fields that need no question, by "action field" or by the field alone. */
const EXEMPT: Readonly<Record<string, string>> = Object.fromEntries(
  (
    [
      [
        "Compares versions or proves who holds a stream; it chooses nothing.",
        [
          ".expectedScopeVersion",
          ".expectedConnectionEpoch",
          ".expectedPreviewToken",
          ".ownerKey",
          ".connectionEpoch",
          ".connectionTicket",
          ".expectedAuthorityEpoch",
          "recoverSandbox .selection.authorityEpoch",
          "recoverSandbox .target.authorityEpoch",
          "syncSessionRealtimeLedger .connectionId",
          "acknowledgeStream .acknowledgeShared",
          "forkSession .workspaceSharedAcknowledged",
        ],
      ],
      [
        "Something new was never private, and sharing it in the workspace stays here.",
        [
          "addDocument .visibility",
          "createBotTemplate .visibility",
          "createChannel .visibility",
          "createKnowledgeDrop .visibility",
          "createScheduledTask .visibility",
          "createSession .visibility",
          "createWorkspaceArtifact .visibility",
          "importArchivedSession .visibility",
          "publishSandboxFileArtifact .visibility",
          "saveNewSessionDraft .options.visibility",
        ],
      ],
      [
        "Who may edit or reach something new, here in the workspace.",
        [
          "createAgent .editAccess",
          "createAgentFromTemplate .editAccess",
          "addDocument .agentAccess",
          "createKnowledgeDrop .agentAccess",
          "createSession .agentAccess",
          "createScheduledTask .agentConfig.agentAccess",
        ],
      ],
      [
        "Which memories a new chat reads: the workspace's or the person's own, in their own chat.",
        [
          "createSession .memoryScope",
          "createSession .scopeSubjectId",
          "createScheduledTask .agentConfig.memoryScope",
        ],
      ],
      [
        "The workspace's own repositories; the person's are compared by .resources[].connectionType.",
        [
          "createScheduledTask .agentConfig.resources[].credentialBindingId",
          "createScheduledTask .agentConfig.resources[].access",
          "createScheduledTask .agentConfig.resources[].connectionId",
          "createSession .resources[].credentialBindingId",
          "createSession .resources[].access",
          "createSession .resources[].connectionId",
          "saveComposerDraft .resources[].credentialBindingId",
          "saveComposerDraft .resources[].access",
          "saveComposerDraft .resources[].connectionId",
          "saveNewSessionDraft .resources[].credentialBindingId",
          "saveNewSessionDraft .resources[].access",
          "saveNewSessionDraft .resources[].connectionId",
          "sendEvent .payload.resources[].credentialBindingId",
          "sendEvent .payload.resources[].access",
          "sendEvent .payload.resources[].connectionId",
          "steerMessage .resources[].credentialBindingId",
          "steerMessage .resources[].access",
          "steerMessage .resources[].connectionId",
          "submitComposerDraft .resources[].credentialBindingId",
          "submitComposerDraft .resources[].access",
          "submitComposerDraft .resources[].connectionId",
        ],
      ],
      [
        "Picks among the tools the workspace gives every chat, or leaves some out.",
        [
          "createSession .tools[].allowedTools",
          "createSession .excludedMcpServerIds",
          "createScheduledTask .agentConfig.tools[].allowedTools",
          "createScheduledTask .agentConfig.toolPolicy",
          "createScheduledTask .agentConfig.toolPolicy.excludedMcpServerIds",
          "saveNewSessionDraft .tools[].allowedTools",
          "saveNewSessionDraft .options.excludedMcpServerIds",
        ],
      ],
      [
        "How a new goal may change, which nobody has chosen to review yet.",
        [
          "createSession .goal.mutationPolicy",
          "createScheduledTask .agentConfig.goal.mutationPolicy",
          "saveNewSessionDraft .options.goal.mutationPolicy",
        ],
      ],
      ["What a model can do, not what anyone may.", [".definition.capabilities"]],
      [
        "A page element's role, or a permission the page asks its own browser for.",
        [
          "actInBrowser .action.locator.role",
          "actInBrowser .action.from.role",
          "actInBrowser .action.to.role",
          "actInBrowser .action.permission",
          "actInBrowser .action.actions[].locator.role",
          "actInBrowser .action.actions[].from.role",
          "actInBrowser .action.actions[].to.role",
          "actInBrowser .action.actions[].permission",
          "actInComputer .action.locator.role",
          "actInComputer .action.actions[].locator.role",
        ],
      ],
      [
        "Part of an answer to a question, which asks whatever it holds.",
        [
          "sendEvent .payload.approvalId",
          "sendEvent .payload.response.answers[].secret.vaultName",
          "sendEvent .payload.response.secretAnswers[].vaultId",
          "sendEvent .payload.secretAnswers[].vaultId",
        ],
      ],
      [
        "Names what the change is about.",
        [
          "updateConnectorToolPermissions .connectionId",
          "updateGitHubActionPolicy .actor.connectionId",
          "setSessionInboxMute .scope",
          "syncSessionRealtimeLedger .entries[].role",
        ],
      ],
      [
        "Only looks at what a change would do.",
        [
          "previewMachineAudience .audience",
          "previewMachineAudience .ownerSubjectId",
          "previewOpenGeniSlackAgentUpdate .connectionId",
          "prepareKnowledgeSave .collectionCursors.needs_review",
        ],
      ],
      [
        "Takes effect only when the setup is activated, which asks.",
        ["updateAgentSetup .choice.updates.slackBotConnectionId", "updateAgentSetup .choice.scope"],
      ],
      [
        "An account, login or connection added before, which the route lets this person use here.",
        [
          "setSessionModelAccount .connectionId",
          "startBrowserAuthRun .siteAuthConnectionId",
          "startBrowserAuthRun .authorityId",
          "reportBrowserAuthRun .authorityId",
          "createScheduledTask .agentConfig.slackBotConnectionId",
          "createAutomationTemplate .triggers[].source.mcpServerId",
          "updateAutomationTemplate .triggers[].source.mcpServerId",
        ],
      ],
      [
        "The route refuses to change it while the collection holds anything.",
        ["defineSiteDataCollection .accessMode"],
      ],
      [
        "Limits a new vault to fewer workspaces, or to this one's.",
        [
          "POST /v1/workspaces/:workspaceId/vaults .availability.allowedWorkspaceIds",
          "POST /v1/workspaces/:workspaceId/vaults .availability.allowPersonalWorkspaces",
        ],
      ],
      [
        "Which of the settings the change is about; what they become may only be off.",
        [
          "createScheduledTask .agentLearning",
          "createScheduledTask .agentLearning.scope",
          "updateScheduledTask .agentLearning",
          "updateScheduledTask .agentLearning.scope",
          "updateScheduledTask .agentLearning.baselineScope",
        ],
      ],
      [
        "Not about access.",
        [
          ".overlapPolicy",
          ".consistency.expectedPublicIp",
          "createScheduledTask .agentConfig.approvalTimeoutSeconds",
          "createSession .policyRole",
          "updateSidebarLayout .scope",
          "createWorkspaceInstructionPolicyDraft .scope",
          "createWorkspaceInstructionPolicyOnboardingProposal .scope",
          "beginFileUpload .scope",
        ],
      ],
    ] as const
  ).flatMap(([reason, fields]) => fields.map((field) => [field, reason])),
);

type Schema = Record<string, any>;

/** Every field of a request body whose name says it can give access, with the values it takes. */
function accessFields(id: string): Map<string, unknown[]> {
  const found = new Map<string, unknown[]>();
  const walk = (schema: Schema | undefined, path: string, depth: number): void => {
    if (!schema || typeof schema !== "object" || depth > 9) return;
    for (const key of ["anyOf", "oneOf", "allOf"])
      for (const each of schema[key] ?? []) walk(each, path, depth + 1);
    if (schema["items"]) walk(schema["items"], `${path}[]`, depth + 1);
    for (const [name, field] of Object.entries<Schema>(schema["properties"] ?? {})) {
      const at = `${path}.${name}`;
      walk(field, at, depth + 1);
      if (!GIVES_ACCESS.test(name)) continue;
      const values = [field, ...(field["anyOf"] ?? field["oneOf"] ?? [])].flatMap((each: Schema) =>
        "const" in each ? [each["const"]] : (each["enum"] ?? []),
      );
      found.set(at, [...(found.get(at) ?? []), ...values]);
    }
  };
  const described = describeAction(findAppAction(id)!) as { input?: { schema: Schema }[] };
  for (const input of described.input ?? []) walk(input.schema, "", 0);
  return found;
}

/** A body with one value at a path such as ".resources[].access". */
function bodyWith(path: string, value: unknown): unknown {
  if (path === "") return value;
  if (path.startsWith("[]")) return [bodyWith(path.slice(2), value)];
  const [, key, rest] = /^\.([^.[]+)(.*)$/.exec(path)!;
  return { [key!]: bodyWith(rest!, value) };
}

test("a request field that can give access changes the decision, or says why it needn't", () => {
  const undecided = new Set<string>();
  const used = new Set<string>();
  for (const id of WORKSPACE_ACCESS_RUNS) {
    const entry = findAppAction(id)!;
    const decide = (body: object) =>
      JSON.stringify(workspaceAccessDecision(entry, { body: { ...PLAIN[id], ...body } }, HERE));
    const fields = [...accessFields(id)];
    const changes = new Set(
      fields.flatMap(([field, values]) =>
        [...values, true, false, "x", ["x"], { x: "x" }, [{ x: "x" }]].some(
          (value) => decide(bodyWith(field, value) as object) !== decide({}),
        )
          ? [field]
          : [],
      ),
    );
    for (const [field] of fields) {
      // A field is decided where what it holds, or what holds it, is.
      if ([...changes].some((each) => each.startsWith(field) || field.startsWith(each))) continue;
      const reason = [`${id} ${field}`, field].find((name) => Object.hasOwn(EXEMPT, name));
      if (reason) used.add(reason);
      else undecided.add(`${id} ${field}`);
    }
  }
  expect([...undecided]).toEqual([]);
  // An exemption nothing needs any more goes.
  expect(Object.keys(EXEMPT).filter((name) => !used.has(name))).toEqual([]);
});
