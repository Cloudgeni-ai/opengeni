import { describe, expect, test } from "bun:test";
import path from "node:path";
import { OpenGeniBrowserClient } from "../src/browser";
import { OpenGeniClient } from "../src/index";
import { OpenGeniCoreClient } from "../src/core";
import { OpenGeniClient as OpenGeniArtifactClient } from "../src/artifacts";
import { OpenGeniDocumentAuthorityClient } from "../src/document-authority";

const repoRoot = path.resolve(import.meta.dir, "../../..");
const clientDirectory = path.join(repoRoot, "packages/sdk/src/client");

/** The eager client's source: one file per API area. */
async function readClientSource(): Promise<string> {
  const files = [...new Bun.Glob("*.ts").scanSync(clientDirectory)].sort();
  const sources = await Promise.all(
    files.map((file) => Bun.file(path.join(clientDirectory, file)).text()),
  );
  // As one program: the files' imports of each other would redeclare every name.
  return sources.join("\n").replace(/^import\b[^;]*;$/gm, "");
}

// These methods predate the browser-specific entry. Keep the list explicit so
// removing legacy surface tightens the boundary, while adding a browser-unused
// method to the eager client fails review until it moves to a focused subpath.
const legacyBrowserUnusedMethods = [
  // Identity proposals are confirmed in the conversation that made them.
  "activateCompanyProfileRevision",
  "addDocument",
  "advanceExternalBrowserAuthRun",
  "applyGoalRevision",
  "browseAtlassianSources",
  "captureComputerTarget",
  "codexAccountUsage",
  "codexDisconnect",
  "codexStatus",
  "createDocumentBase",
  "createWorkspaceInstructionPolicyOnboardingProposal",
  "createOrganization",
  "deleteDocument",
  "diffCompanyProfileRevisions",
  "diffWorkspaceInstructionPolicyRevisions",
  "exportWorkspaceState",
  "getCompanyProfileRevision",
  // The retired organization identity: the web app no longer reads or edits it.
  "getCompanyProfileAgentPolicy",
  "listCompanyProfile",
  "updateCompanyProfile",
  "updateCompanyProfileAgentPolicy",
  "getDocumentBase",
  "getDocumentOriginalFile",
  "getLatestEventResult",
  "getLatestStartedTurn",
  // Shared Insights methods are adopted by the separately owned Insights UI.
  "getOrganizationInsightsUsage",
  // The overloaded Insights call-list API predates this boundary too. Erasing
  // type signatures must not mistake its overloads for runtime consumers.
  "listInsightsCalls",
  // Keep the existing summary/workspace reads available to SDK callers after
  // Insights moved to getOrganizationModelUsage.
  "getOrganizationUsageSummary",
  "getOrganizationUsageWorkspacePage",
  "getPreferenceRegistryFullContent",
  "getPreferenceRegistrySummary",
  "getRetainedArtifactContent",
  "getSessionRetainedArtifactContent",
  "getVideoGenerationOperation",
  "gitLog",
  "gitShow",
  "githubConnectUrl",
  "importLegacyWorkspaceInstructionPolicyDraft",
  // Retain the existing public SDK method after the browser's duplicate
  // override-settings navigation was removed in #2490.
  "listAgentLearningOverrides",
  "listDocuments",
  // The rebuilt Knowledge page folds Files into Knowledge entries, and the
  // organization identity is drafted rather than edited or rolled back inline.
  "listFiles",
  "listGoalRevisionPage",
  "listGoalRevisions",
  "moveDocument",
  "openExternalBrowserAuthFlow",
  // The organization account page reads usage from the account overview, so
  // this standalone usage read stays available to SDK callers only.
  "organizationCodexAccountUsage",
  "rejectGoalRevision",
  "rollbackCompanyProfile",
  "rollbackGoalRevision",
  "setAtlassianLifecycle",
  "startApiIntegrationOAuth",
  "startOpenGeniSlackBotInstall",
  "startPersonalGitHubOAuth",
  "undoGovernedLearningActivation",
  "updateOrganizationWorkspaceSettings",
  // The session agent-configuration panel (web milestone M5) adopts this.
  "verifyPersonalGitHubRepositorySelections",
];

// The agent's browser still capture uses the same authenticated, bounded SDK
// response transport as the existing computer capture method. It is intentionally
// available to runtime callers even though the web UI does not call it.
const agentInteractionMethods = [
  "callNativeComputerTool",
  "getNativeComputerToolReceipt",
  "captureBrowserTarget",
  "getBrowserTargetState",
  "readBrowserDom",
  "openBrowserTargetWithInventory",
  // Recovering a browser from a copied working directory is an operator or
  // agent action; the web console has no adoption screen yet.
  "inspectBrowserSessionWorkingCopy",
  "adoptBrowserSessionWorkingCopy",
  "getBrowserSessionWorkingCopyAdoption",
  "revertBrowserSessionWorkingCopyAdoption",
  // Recording a browser flow is an agent action (browser_record); the console
  // plays the saved video as an ordinary artifact.
  "startBrowserRecording",
  "getBrowserRecording",
  "saveBrowserRecording",
  // One bounded step of saving a browser download, which the agent's
  // browser_download_save tool follows; the console saves with the full call.
  "saveBrowserDownloadStep",
];

// Server-side integrations replace the Skills a session carries, and hosts that
// attach their own session MCP servers manage those tools' Allow/Ask/Block
// choices; the web console calls none of these methods.
const integrationMethods = [
  "getSessionMcpToolPermissions",
  "updateSessionMcpToolPermissions",
  "updateSessionSkills",
  // Site Data management for hosts and scripts; the web Data tab reads,
  // deletes and exports, and agents manage collections with tools.
  "defineSiteDataCollection",
  "deleteSiteDataCollection",
  "deleteSiteDataFile",
  "getSiteDataFileUrl",
  "importSiteData",
  "listSiteDataFiles",
  "resetSiteDataCollection",
  // Site SQL management for hosts and scripts; the web Data tab only reads
  // the database's status and turns it on or off, and agents use tools.
  "defineSiteSqlQuery",
  "deleteSiteSqlQuery",
  "executeSiteSql",
  "exportSiteSql",
  "importSiteSql",
  "inspectSiteSql",
  "migrateSiteSql",
  "querySiteSql",
  "resetSiteSql",
  "runSiteSqlQuery",
  // App data sync management for hosts and scripts; agents use the
  // app_sync_* tools and Apps read status through the Site runtime.
  "createAppSync",
  "deleteAppSync",
  "getAppSyncOptInReview",
  "getAppSyncStatus",
  "listAppSyncs",
  "runAppSync",
  "setAppSyncOptIn",
  "updateAppSync",
  // App webhook management for hosts and scripts; agents use the
  // app_webhook_* tools. Apps notify through the Site runtime (site.notify).
  "createAppWebhook",
  "deleteAppWebhook",
  "listAppWebhooks",
  "notifyFromApp",
  "updateAppWebhook",
  // The workspace default limit profile for published Sites, for hosts and
  // admin scripts; the web console sets limits per Site.
  "getSiteLimitProfile",
  "updateSiteLimitProfile",
  // The Excel add-in reaches its workbook tickets and list through a host's
  // session proxy; the web console has no Office surface.
  "createOfficeWorkbookTicket",
  "listOfficeWorkbooks",
];

// The native app exchanges its sign-in code, signs out, lists the newest chats
// of its sidebar projects and manages push and
// AI processing consent through the public client. The web app only starts the
// authorization (and approves a relayed one); Excel creates and polls its relay.
const nativeAppMethods = [
  "answerAgentCall",
  "createNativeAppRelay",
  "declineAgentCall",
  "exchangeNativeAppCode",
  "getAiProcessingConsent",
  "grantAiProcessingConsent",
  "withdrawAiProcessingConsent",
  "getAgentCall",
  "getNativePushDevice",
  "listProjectChats",
  "pollNativeAppRelay",
  "registerNativePushDevice",
  "signOutNativeApp",
  "unregisterNativePushDevice",
];

// A product embedding Opengeni states, from its backend as the person, which
// of their phones it rings for agent calls; no Opengeni browser surface uses it.
const embeddingProductMethods = ["getAgentCallHostPhones", "setAgentCallHostPhones"];

// App server code runs with logs are read by the app's chat agent
// (`app_server_runs`) and SDK consumers; the console shows only the status line.
const appServerRunMethods = ["listAppServerRuns"];

// #3470 retired the preference editor and learning/onboarding hooks, not their
// public SDK contracts. Preserve these existing browser methods for old bundles
// and SDK consumers; their browser transport is exercised in the corresponding
// preference-registry, workspace-learning and instruction-policy tests.
const retiredSettingsMethods = [
  "activatePreferenceRegistryRevision",
  "correctPreferenceRegistry",
  "createPreferenceRegistryProposal",
  "deactivatePreferenceRegistry",
  "getWorkspaceLearningHistory",
  "listPreferenceRegistry",
  "listWorkspaceInstructionPolicyOnboardingProposals",
  "rejectPreferenceRegistryProposal",
  "removeOrganizationSkill",
  "supersedePreferenceRegistry",
  // The personal-fallback opt-in is retired (a person turns their own
  // subscription on per workspace instead); the read stays for SDK callers.
  "getModelAccountPreferences",
];

// The web stopped calling the native Google Drive lifecycle methods when Drive
// became one MCP connection; they remain on the SDK for existing callers.
const retiredGoogleDriveNativeMethods = [
  "disconnectGoogleDriveConnection",
  "transitionGoogleDriveLifecycle",
];

// These browser-facing account APIs landed before their separately reviewed
// settings (#4123) and picker (#4169) UI. Keep the pending surface explicit;
// remove each entry when its browser consumer lands (the equality below enforces it).
const pendingModelAccountMethods = ["getOrganizationModelAccountSettings"];

// Organization credit alerts land as a backend/SDK slice before the separately
// owned billing settings and inbox UI. Remove each classification when that
// browser consumer lands; the exact equality below enforces the handoff.
const pendingBillingAlertMethods = ["listBillingCreditNotifications"];

// The Agents page has no revision history view yet; agent revisions are read
// by SDK callers. Remove the entry when a browser consumer lands.
const pendingAgentsMethods = ["listAgentRevisions"];

// A shared agent is in every linked Slack workspace, so the web neither places
// it in one Slack workspace nor takes it out of one; the methods stay for
// existing callers (put places it, delete answers why it cannot leave).
const alwaysAvailableAgentSlackMethods = [
  "deleteAgentSlackAvailability",
  "putAgentSlackAvailability",
];

// The Agents page replaced the Bot templates and Slack agents screens, so the
// web calls the /agents methods instead. The legacy methods stay on the SDK for
// existing callers until the contract step removes them.
const retiredLegacyAgentScreenMethods = [
  "createBotTemplate",
  "createOpenGeniSlackAgent",
  "deleteBotTemplate",
  "deleteOpenGeniSlackAgent",
  "getBotTemplate",
  "listBotTemplates",
  "listOpenGeniSlackAgentChannels",
  "postOpenGeniSlackAgentIntro",
  "updateBotTemplate",
  "updateOpenGeniSlackAgent",
  "updateOrganizationSkillReach",
];

// Chat share links: the public share page reads a link without the SDK (no
// credentials, no SDK bundle for someone without an account), and listing a
// person's links is offered to the agent and SDK callers, not a web screen yet.
const chatShareLinkMethods = ["getSharedSession", "listSessionShareLinks"];

// A chat's Linked items: agents add them with a tool and API callers with the
// SDK; the web panel only lists and removes them.
const sessionLinkApiMethods = ["addSessionLink"];

// #6256 deleted the unreachable web components that called these (the Atlassian
// source dialog, schedule Slack posting and sandbox artifact download). The
// public SDK methods stay for existing callers.
const retiredDeadWebComponentMethods = [
  "listScheduledTaskSlackChannels",
  "publishSandboxFileArtifact",
  "saveAtlassianSources",
  // Integration Knowledge sync is retired, with its Google Drive source
  // dialog; these routes now answer 410 for existing callers.
  "browseGoogleDriveFacetSource",
  "saveGoogleDriveFacetSource",
  "saveOrganizationSkill",
];

// SDK callers read one page of the workspace list; the web reads the whole
// list through listWorkspaces(). Remove it when a browser consumer lands.
const workspacePageMethods = ["listWorkspacesPage"];

// Lets a call drop a replacement connection it never used. The voice controller
// doesn't make such replacements yet. Remove the entry when it does.
const pendingRealtimeReleaseMethods = ["releaseSessionRealtimeConnection"];

// The settings rail can show "needs you" counts, but none are placed yet (a
// product decision). Remove the entry when a browser consumer lands.
const pendingAttentionCountMethods = ["getWorkspaceAttentionCounts"];

// Cards are ordered by priority now, so the web has no setting for who keeps the
// order. The deprecated methods stay for SDK consumers.
const retiredDecisionCardMethods = ["getDecisionCardSettings", "setDecisionCardSettings"];

// SDK callers read one agent's usage; the web's agent page no longer shows its
// cost (Insights > Usage groups by Agent through its own usage source).
const agentUsageMethods = ["getWorkspaceInsightsUsage"];

// Organization instruction history and rollback are API/SDK-only for now: the
// console editor saves the current text but has no revision list yet. Remove
// the entry when a browser consumer lands.
const organizationInstructionHistoryMethods = [
  "getOrganizationInstructionPolicyRevision",
  "rollbackOrganizationInstructionPolicy",
];

function countIdentifier(source: string, identifier: string): number {
  return source.match(new RegExp(`\\b${RegExp.escape(identifier)}\\b`, "g"))?.length ?? 0;
}

function browserUnusedMethods(clientSource: string, browserSource: string): string[] {
  // A method named in a public projection type is not a runtime call. Count
  // references after erasing types so adding typed views cannot hide unused API.
  const runtimeSource = new Bun.Transpiler({ loader: "ts" }).transformSync(clientSource);
  const methodNames = [
    ...clientSource.matchAll(/^  (?:async )?([A-Za-z_$][A-Za-z0-9_$]*)\(/gm),
  ].map((match) => match[1]!);
  return [...new Set(methodNames)]
    .filter(
      (methodName) =>
        countIdentifier(browserSource, methodName) === 0 &&
        countIdentifier(runtimeSource, methodName) === 1,
    )
    .sort();
}

async function readBrowserProductionSources(): Promise<string> {
  const glob = new Bun.Glob("**/*.{ts,tsx}");
  const roots = ["apps/web/src", "packages/react/src"];
  const sources: string[] = [];

  for (const root of roots) {
    for await (const file of glob.scan({ cwd: path.join(repoRoot, root), absolute: true })) {
      if (/\.(?:test|spec)\.[^.]+$/.test(file)) continue;
      sources.push(await Bun.file(file).text());
    }
  }

  return sources.join("\n");
}

describe("browser client runtime surface", () => {
  test("session model defaults are on the public integration client, not the browser client", () => {
    const options = { baseUrl: "https://api.example.test" };
    expect(new OpenGeniClient(options).setSessionModelSettings).toBeFunction();
    expect(new OpenGeniBrowserClient(options)).not.toHaveProperty("setSessionModelSettings");
  });

  test.each(["getOrganizationApiKey", "updateOrganizationApiKey"] as const)(
    "keeps %s on all non-browser public clients but out of the browser client",
    (methodName) => {
      const options = { baseUrl: "https://api.example.test" };
      const clients = [
        new OpenGeniClient(options),
        new OpenGeniCoreClient(options),
        new OpenGeniArtifactClient(options),
        new OpenGeniDocumentAuthorityClient(options),
      ];
      const browserClient = new OpenGeniBrowserClient(options);

      for (const client of clients) expect(client[methodName]).toBeFunction();
      expect(browserClient).not.toHaveProperty(methodName);
    },
  );

  test("rejects new SDK methods that the browser does not use", async () => {
    const [clientSource, browserSource] = await Promise.all([
      readClientSource(),
      readBrowserProductionSources(),
    ]);
    expect(browserSource).toContain("@opengeni/sdk/browser");
    expect(browserSource).not.toContain("@opengeni/sdk/core");
    expect(browserUnusedMethods(clientSource, browserSource)).toEqual(
      [
        ...legacyBrowserUnusedMethods,
        ...agentInteractionMethods,
        ...integrationMethods,
        ...nativeAppMethods,
        ...embeddingProductMethods,
        ...appServerRunMethods,
        ...retiredSettingsMethods,
        ...retiredGoogleDriveNativeMethods,
        ...pendingModelAccountMethods,
        ...pendingBillingAlertMethods,
        ...pendingAgentsMethods,
        ...alwaysAvailableAgentSlackMethods,
        ...retiredLegacyAgentScreenMethods,
        ...chatShareLinkMethods,
        ...sessionLinkApiMethods,
        ...retiredDeadWebComponentMethods,
        ...workspacePageMethods,
        ...pendingAttentionCountMethods,
        ...pendingRealtimeReleaseMethods,
        ...retiredDecisionCardMethods,
        ...agentUsageMethods,
        ...organizationInstructionHistoryMethods,
      ].sort(),
    );
  });

  test("still detects an unclassified addition while allowing an actual browser consumer", async () => {
    const [clientSource, browserSource] = await Promise.all([
      readClientSource(),
      readBrowserProductionSources(),
    ]);
    const baseline = browserUnusedMethods(clientSource, browserSource);
    const extendedClient = `${clientSource}\nclass ExtraClient {\n  async unclassifiedSdkMethod() {}\n}\n`;
    expect(browserUnusedMethods(extendedClient, browserSource)).toEqual(
      [...baseline, "unclassifiedSdkMethod"].sort(),
    );
    expect(
      browserUnusedMethods(
        `${extendedClient}\ntype Projection = Pick<ExtraClient, "unclassifiedSdkMethod">;`,
        browserSource,
      ),
    ).toEqual([...baseline, "unclassifiedSdkMethod"].sort());
    expect(
      browserUnusedMethods(extendedClient, `${browserSource}\nclient.unclassifiedSdkMethod();`),
    ).toEqual(baseline);
  });
});
