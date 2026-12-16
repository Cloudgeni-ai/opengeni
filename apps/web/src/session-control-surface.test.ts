import { describe, expect, test } from "bun:test";

async function source(path: string): Promise<string> {
  return Bun.file(`${import.meta.dir}/${path}`).text();
}

describe("session control surface architecture", () => {
  test("all three account-inventory callsites pass the live tri-state read grant", async () => {
    for (const [path, workspace] of [
      ["../../../packages/react/src/app/routes/session.tsx", "props.session.workspaceId"],
      ["../../../packages/react/src/app/routes/sessions-index.tsx", "workspaceId"],
      ["components/schedules/schedule-form-page.tsx", "workspaceId"],
    ] as const) {
      const route = await source(path);
      const start = route.indexOf("const connectionAccounts = useConnectionAccounts(");
      expect(start).toBeGreaterThan(-1);
      const call = route.slice(start, route.indexOf("\n  );", start));
      expect(call).toContain("context.accessContext === null");
      expect(call).toContain("hasWorkspacePermission(");
      expect(call).toContain("context.accessContext,");
      expect(call).toContain(workspace);
      expect(call).toContain('"connections:read"');
    }
  });

  test("new-session Send stays available when background draft saving conflicts", async () => {
    const route = await source("../../../packages/react/src/app/routes/sessions-index.tsx");
    expect(route).toContain("draftConflict: null,");
    expect(route).toContain("newSessionDraft.flushForSend(submittedSnapshot)");
    expect(route).toContain("<NewSessionDraftSyncNotice />");
    expect(route).toContain("newSessionDraft.isCurrentSignature(visibleSignature)");
    expect(route).toContain("suspendAutosave: submitting");
    expect(route).toContain("disabled={newSessionDraft.loading || submitting}");
    expect(route).toContain("if (!outcomeUnknown) await preserveNewerLocalDraft()");
    // Send is never checked against the draft, so there is no retry loop. Only
    // an older server can still refuse it; that one attempt must not leave
    // "Draft not saved" up or autosave paused.
    expect(route).toMatch(
      /if \(draftConflict\) \{\s*await preserveNewerLocalDraft\(\);\s*(?:\/\/[^\n]*\s*)*newSessionDraft\.clearError\(\);\s*toast\.error\("Couldn't send", \{\s*description: draftConflictDuringSendText\(draftChangedElsewhere\),/,
    );
    // Other tabs are named only when the refusal showed the draft moved on.
    expect(route).toContain("newSessionDraftConflictRevision(error) !== flushed.revision");
    expect(route).not.toContain("for (let attempt");
    expect(route).not.toContain("newSessionDraft.conflict ||");
    expect(route).not.toContain("!newSessionDraft.conflict &&");
    expect(route).not.toContain("newSessionDraft.conflict !== null ||");
  });

  test("new-chat outage shows the composer's one connection line instead of raw errors", async () => {
    const route = await source("../../../packages/react/src/app/routes/sessions-index.tsx");
    // One notice, in the composer: no second "updating" box below it.
    expect(route).not.toContain("OPENGENI_UPDATING_NOTICE");
    // The draft and accounts reads both feed that line (connectionWaitState).
    expect(route).toContain("...connectionWaitState([");
    expect(route).toContain("unavailable: newSessionDraft.unavailable,");
    expect(route).toContain(
      "{ unavailable: connectionAccounts.unavailable, maintenance: connectionAccounts.maintenance }",
    );
    expect(route).toContain(
      "error: newSessionDraft.unavailable || newSessionDraft.conflict ? null : newSessionDraft.error",
    );
    expect(route).toContain("newSessionDraft.reportUnavailable(error)");
    expect(route).toContain('"Couldn\'t send your message. Try again."');
    expect(route).not.toContain("Couldn't check connected accounts. Retry to send your message.");
  });

  test("new and existing composers use the same popover pattern", async () => {
    const newSession = await source("../../../packages/react/src/app/routes/sessions-index.tsx");
    const existingSession = await source("../../../packages/react/src/app/routes/session.tsx");
    expect(newSession).not.toContain('expandedPanelPresentation="dialog"');
    // The composer sits at the bottom of Home, so its menus open upward, as in a chat.
    expect(newSession).toContain('menuSide="top"');
    expect(newSession).not.toContain('menuSide="bottom"');
    expect(newSession).toContain("draftChatSettings={{");
    expect(newSession.match(/<ComposerMobilePlus\b/g)).toHaveLength(1);
    expect(newSession).toContain("agentLearning: draft.agentLearning");
    expect(existingSession).not.toContain('expandedPanelPresentation="dialog"');
    expect(newSession).not.toContain("voiceModel={{");
    // Voice has no caret: its settings open from the button itself.
    expect(newSession).toContain('modelMenu="context"');
    expect(newSession).not.toContain('modelMenu="split"');
    const plus = await source(
      "../../../packages/react/src/app/components/composer-mobile-plus.tsx",
    );
    const panel = await source(
      "../../../packages/react/src/app/components/composer-mobile-plus-panel.tsx",
    );
    expect(plus).toContain('import("./composer-mobile-plus-panel")');
    expect(plus).toContain("{open ? (");
    expect(panel).toContain('setPanel("settings")');
    expect(panel).not.toContain("setSettingsOpen");
    expect(plus).not.toContain("setSettingsOpen");
  });

  test("an existing chat's Chat settings opens the dock's Settings tab at Agent learning", async () => {
    const route = await source("../../../packages/react/src/app/routes/session.tsx");
    // The composer hands the click to the route, which opens the dock...
    expect(route).toContain("onOpen: props.onOpenAgentSettings,");
    // (Only where the dock exists: an embed without it has no Settings tab to open.)
    expect(route).toContain("onOpenAgentSettings={dockEnabled ? openAgentSettings : undefined}");
    expect(route).toContain("openAgentSettingsRequest={");
    // ...on its Settings tab (always present for a loaded chat), focused on Agent learning.
    expect(route).toContain('tab: "agent",');
    expect(route).toContain("openTabRequest={currentTabRequest}");
    expect(route).toContain("learningFocusRequest={agentLearningFocus}");
    expect(route).not.toContain("agentConfig?.enabled");
    // There is no second copy of the per-chat editor in the composer.
    const panel = await source(
      "../../../packages/react/src/app/components/composer-mobile-plus-panel.tsx",
    );
    expect(panel).not.toContain("AgentLearningSettingsEditor");
    expect(panel).toContain("props.chatSettings?.onOpen()");
  });

  test("renders SessionChrome above the composer", async () => {
    const route = await source("../../../packages/react/src/app/routes/session.tsx");
    expect(route.match(/<SessionChrome\b/g)).toHaveLength(1);
    expect(route).not.toContain("<QueueSurface");
    expect(route).not.toContain("<GoalSurface");
    expect(route).not.toContain("<ComposerAgentsPill");
    expect(route.indexOf("<SessionChrome")).toBeLessThan(route.indexOf("<ConsoleComposer"));
    // Both surfaces must share the same max-width child inside the same outer
    // page gutter. Putting the gutter inside only SessionChrome makes it 48px
    // narrower than the composer at desktop widths.
    expect(route).not.toContain('className="mx-auto mb-2 w-full max-w-3xl shrink-0 px-4 sm:px-6"');
    // The status row and the composer region share one gutter (narrower when
    // the chat sits in a panel beside a Site; a workbench pane is a peer of
    // the page, so it keeps the page's gutter).
    expect(route).toContain('const narrowPanel = props.placement === "panel" && !workbenchPane;');
    expect(route).toContain('const gutter = narrowPanel ? "px-3" : "px-4 sm:px-6";');
    expect(route).toContain(
      'className={cn("mb-1 w-full shrink-0 has-[>div:empty]:hidden", gutter)}',
    );
    expect(route.match(/\bgutter,\n\s+readOnlyArchive && "hidden"/g)).toHaveLength(1);
    // An archived chat is read-only, so a failed last turn offers no Retry.
    expect(route).toMatch(/const failureRecovery =\s*!props\.hasNewer &&\s*!readOnlyArchive &&/);
    // The wait status is a chip in SessionChrome, not a separate banner row.
    expect(route).not.toContain("<LazySessionWaitStatus");
  });

  test("current model pacing is shown above the composer, never on an older history page", async () => {
    const route = await source("../../../packages/react/src/app/routes/session.tsx");
    expect(route).toContain("const modelRecovery = props.hasNewer");
    expect(route).toContain(
      "currentModelRecovery({ ...props.session, effectiveControl: admissionControl }, props.events)",
    );
    expect(route.match(/<ModelRecoveryNotice\b/g)).toHaveLength(1);
    expect(route.indexOf("<ModelRecoveryNotice")).toBeLessThan(route.indexOf("<ConsoleComposer"));
  });

  test("makes the full chat viewport a file drop target", async () => {
    const route = await source("../../../packages/react/src/app/routes/session.tsx");
    expect(route).toContain("<ChatViewportFileDropTarget");
    expect(route).toContain('data-workspace-scroll-owner="self-managed"');
    expect(route).toContain(
      "enabled={!terminal && context.clientConfig.fileUploads.enabled === true}",
    );
    expect(route).toContain("onFiles={attachments.addFiles}");
  });

  test("shares one route-level attachment lightbox across the timeline and composer", async () => {
    const [sessionRoute, newSessionRoute, chatComposer] = await Promise.all([
      source("../../../packages/react/src/app/routes/session.tsx"),
      source("../../../packages/react/src/app/routes/sessions-index.tsx"),
      source("../../../packages/react/src/components/chat-composer.tsx"),
    ]);
    const providerPattern = /createElement\(\s+LightboxProvider,/g;
    expect([...sessionRoute.matchAll(providerPattern)]).toHaveLength(1);
    const provider = sessionRoute.search(providerPattern);
    const timeline = sessionRoute.indexOf("<MessageTimeline", provider);
    const composer = sessionRoute.indexOf("<ConsoleComposer", timeline);
    const providerEnd = sessionRoute.indexOf("</ChatViewportFileDropTarget>,", composer);

    expect(provider).toBeGreaterThan(-1);
    expect(timeline).toBeGreaterThan(provider);
    expect(composer).toBeGreaterThan(timeline);
    expect(providerEnd).toBeGreaterThan(composer);
    expect([...newSessionRoute.matchAll(providerPattern)]).toHaveLength(1);
    expect(chatComposer).not.toContain("<LightboxProvider>");
  });

  test("wires the authenticated retained screenshot loader into the production timeline", async () => {
    const route = await source("../../../packages/react/src/app/routes/session.tsx");
    expect(route).toContain("createSessionRetainedScreenshotLoader(");
    expect(route).toContain("loadRetainedScreenshot={loadRetainedScreenshot}");
  });

  test("keeps host-owned auth recovery out of the native connection broker", async () => {
    const route = await source("../../../packages/react/src/app/routes/session.tsx");
    const hostGuard = route.indexOf('if (item.authoritySource === "host")');
    const nativeRecovery = route.indexOf("if (item.capability)", hostGuard);
    const hostBranch = route.slice(hostGuard, nativeRecovery);

    expect(hostGuard).toBeGreaterThan(-1);
    expect(nativeRecovery).toBeGreaterThan(hostGuard);
    expect(hostBranch).toContain("page.assign(item.authorizationUrl)");
    expect(hostBranch).not.toContain("listConnections");
    expect(hostBranch).not.toContain("startConnectionOAuth");
  });

  test("offers failed-session model recovery to Personal workspace connection owners", async () => {
    const route = await source("../../../packages/react/src/app/routes/session.tsx");
    const recoveryGateStart = route.indexOf("const canConnectModel = hasWorkspacePermission(");
    const recoveryGate = route.slice(recoveryGateStart, recoveryGateStart + 240);

    expect(recoveryGateStart).toBeGreaterThan(-1);
    expect(recoveryGate).toContain('"connections:write"');
    expect(recoveryGate).not.toContain('"workspace:admin"');
  });

  test("failed-session recovery uses an execution control, never a synthetic user message", async () => {
    const route = await source("../../../packages/react/src/app/routes/session.tsx");
    expect(route).not.toContain("FAILURE_CONTINUATION_MESSAGE");
    expect(route).not.toContain("Continue from the last failure");
    expect(route).toContain("context.client.retrySession(");
    expect(
      /retryFailedSession\(\s*props\.failure\.failureEventId,\s*composerPolicy,?\s*\)/u.test(route),
    ).toBe(true);
    expect(route).toContain('workspacePermissions.includes("sessions:control")');
    expect(route).toContain('admissionControl.state === "paused"');
    expect(route).toContain("context.client.resumeSession(");
  });

  test("routes every markdown sandbox file reference into Files without implicit publication", async () => {
    const route = await source("../../../packages/react/src/app/routes/session.tsx");
    expect(route).toContain("onSandboxFile={props.onOpenSandboxFile}");
    expect(route).not.toContain("downloadSandboxFileArtifact");
  });

  test("has no second Agents home in the header or dock", async () => {
    const [header, lineage, route] = await Promise.all([
      source("../../../packages/react/src/app/components/rail/session-header.tsx"),
      source("../../../packages/react/src/app/components/session/subagents.tsx"),
      source("../../../packages/react/src/app/routes/session.tsx"),
    ]);
    expect(header).not.toContain("agentsSlot");
    expect(lineage).not.toContain("AgentsPanel");
    expect(route).not.toContain('id: "agents"');
  });

  test("keeps the folder above the prompt and context actions inside plus on new sessions", async () => {
    const route = await source("../../../packages/react/src/app/routes/sessions-index.tsx");
    // The quiet row (project, privacy) sits above the composer; inside it the
    // model picker comes first and voice is the idle main button.
    const setupRow = route.indexOf("setupRow={");
    const setup = route.indexOf("<SessionSetupStrip", setupRow);
    const placement = route.indexOf('placement="above"', setup);
    const controls = route.indexOf("controls={", setup);
    const model = route.indexOf("<SessionModelControl", controls);
    const idle = route.indexOf("idleAction={", model);
    const voice = route.indexOf("<NewSessionRealtimeControl", idle);
    expect(setupRow).toBeGreaterThan(-1);
    expect(setup).toBeGreaterThan(setupRow);
    expect(placement).toBeGreaterThan(setup);
    expect(controls).toBeGreaterThan(setup);
    expect(model).toBeGreaterThan(controls);
    expect(idle).toBeGreaterThan(model);
    expect(voice).toBeGreaterThan(idle);

    const setupImplementation = await source(
      "../../../packages/react/src/app/components/session/new-session-setup-strip.tsx",
    );
    expect(setupImplementation).toContain("export function SessionSetupStrip");
    expect(route).toContain("<ComposerMobilePlus");
    expect(route).toContain("<RepositoryContextMenuBody");
    expect(setupImplementation).not.toContain("<SessionToolPicker");
    expect(setupImplementation).toContain("<SessionFolderPicker");
    expect(setupImplementation).not.toContain("<WorkspaceRepositoryPicker");
    expect(setupImplementation).not.toContain("<ModelPicker");
  });

  test("preserves an explicit Default-folder target from the rail into new-session launch", async () => {
    const [rail, route, focusRequest, hydration] = await Promise.all([
      source("../../../packages/react/src/app/components/rail/session-list.tsx"),
      source("../../../packages/react/src/app/routes/sessions-index.tsx"),
      source("../../../packages/react/src/app/lib/create-composer-focus.tsx"),
      source("../../../packages/react/src/app/routes/sessions-index-hydration.tsx"),
    ]);
    expect(rail).toContain('channelId === undefined ? {} : { channelId: channelId ?? "default" }');
    expect(rail).toContain("channelId={props.channelId}");
    expect(rail).not.toContain("channelId={props.channelId ?? undefined}");
    expect(rail).toContain("requestCreateComposerFocus(windowEvents, channelId)");
    expect(focusRequest).toContain("new CustomEvent<CreateComposerFocusIntent>(");
    expect(route).toContain("const requestedChannelId = (");
    expect(route).toContain("nextFocusedNewSessionProjectLaunchIntent(");
    expect(route).toContain("else if (remoteDraftHydratedRef.current)");
    expect(route).toContain("selectProject(recentChannelId, false);");
    expect(hydration).toContain("return newSessionProjectSelection(");
  });

  test("keeps manual folder selection from retriggering launch selection", async () => {
    const route = await source("../../../packages/react/src/app/routes/sessions-index.tsx");
    const selectionStart = route.indexOf("const selectedChannelIdRef = useRef(selectedChannelId);");
    const selectionEnd = route.indexOf(
      "useEffect(() => {\n    resetSessionView();",
      selectionStart,
    );
    const selection = route.slice(selectionStart, selectionEnd);

    expect(selectionStart).toBeGreaterThan(-1);
    expect(selectionEnd).toBeGreaterThan(selectionStart);
    expect(selection).toContain("const selectProject = useLatestCallback(");
    expect(selection).toContain("const previousChannelId = selectedChannelIdRef.current;");
    expect(selection).toContain("setSelectedProjectChannelId(channelId);");
    expect(selection).not.toContain("const selectProject = useCallback(");
    expect(selection).not.toContain("[defaultSandboxBackend, selectedChannelId, selectionHistory]");
    expect(route).toContain(
      "const previousLaunchChannelIdRef = useRef<string | null | undefined>(launchChannelId);",
    );
    expect(route).toContain("const launchProjectIntentRef = useRef(");
    expect(route).toContain(
      'const useCommitSynchronousEffect = typeof window === "undefined" ? useEffect : useLayoutEffect;',
    );
    expect(route).toContain("useCommitSynchronousEffect(() => {");
    expect(route).toContain("nextNewSessionProjectLaunchIntent(");
    expect(route).toContain("previousLaunchChannelIdRef.current = launchChannelId;");
    expect(route).toContain("setProjectProvenancePresent(false);");
    expect(route).toContain("}, [launchChannelId, recentChannelId, selectProject]);");
    expect(route).toContain("onComputeChange={setExplicitComputeDraft}");
    // Machine and folder choices live under "+" > Runs on and go through the
    // explicit compute path, never the launch-selection draft setter.
    const runsOn = await source(
      "../../../packages/react/src/app/components/session/new-session-settings-menu.tsx",
    );
    expect(runsOn).toContain("props.onComputeChange({");
  });

  test("hydrates durable project provenance before normal and realtime create", async () => {
    const route = await source("../../../packages/react/src/app/routes/sessions-index.tsx");

    expect(route).toContain(
      "projectProvenancePresent ? { selectedProjectChannelId: selectedChannelId } : {}",
    );
    expect(route).toContain(
      "hydratedNewSessionProjectProvenancePresent(launchProjectIntentRef.current, remote)",
    );
    expect(route).toContain("resolveHydratedNewSessionProjectSelection({");
    expect(route).toContain("remote,");
    expect(route).toContain("restoredCompute: restored.compute,");
    expect(route.match(/const submission = submissionFromSessionDraft\(/g)).toHaveLength(2);
    expect(route.match(/targetSandboxId: submission\.options\.targetSandboxId/g)).toHaveLength(2);
    expect(route.match(/workingDir: submission\.options\.workingDir/g)).toHaveLength(2);
    expect(route.match(/channelId: selectedChannelId/g)).toHaveLength(2);
  });

  test("Variable Sets are gone from the create and established composers", async () => {
    const [route, establishedRoute] = await Promise.all([
      source("../../../packages/react/src/app/routes/sessions-index.tsx"),
      source("../../../packages/react/src/app/routes/session.tsx"),
    ]);
    for (const text of [route, establishedRoute]) {
      expect(text).not.toContain("session-variable-set-picker");
      expect(text).not.toContain("variableSetIds");
    }
    expect(
      await Bun.file(
        `${import.meta.dir}/components/session/session-variable-set-picker-panel.tsx`,
      ).exists(),
    ).toBe(false);
  });

  test("announces pin results through an independent live region", async () => {
    const [header, list] = await Promise.all([
      source("../../../packages/react/src/app/components/rail/session-header.tsx"),
      source("../../../packages/react/src/app/components/rail/session-list.tsx"),
    ]);
    // A persistent description on the action button would replay the previous
    // pin/unpin result every time keyboard focus returns. The result belongs in
    // the polite live region only, so it is announced at mutation time.
    expect(header).toContain('aria-live="polite"');
    expect(header).not.toContain("aria-describedby");
    // The same visible result can occur after a retry. Both pin surfaces use a
    // helper that still changes the live-region text node for that retry.
    expect(header).toContain("pinLiveAnnouncement");
    expect(list).toContain("pinLiveAnnouncement");
  });

  test("keeps pin and archive one click away while the full row menu stays on right-click", async () => {
    const [list, shared, siteRow] = await Promise.all([
      source("../../../packages/react/src/app/components/rail/session-list.tsx"),
      source("../../../packages/react/src/app/components/rail/rail-row-quick-actions.tsx"),
      source("../../../packages/react/src/app/components/rail/site-session-group-heading.tsx"),
    ]);
    const rowStart = list.indexOf("function SessionRow(");
    const quickActionsStart = list.indexOf("function RowQuickActions(");
    const overflowStart = list.indexOf("function RowActionsMenu(");
    const row = list.slice(rowStart, quickActionsStart);
    const quickActions = list.slice(quickActionsStart, overflowStart);
    const overflow = list.slice(
      overflowStart,
      list.indexOf("function EmptySessions", overflowStart),
    );

    // The row's menu closes its hover preview when it opens (#5368), so the
    // root takes props; match the root element, not ContextMenuTrigger etc.
    expect(row).toMatch(/<ContextMenu[\s>]/);
    expect(row).toContain("<ContextMenuContent");
    expect(row).toContain("<RowQuickActions");
    expect(quickActions).toContain('label={session.pinned ? "Unpin session" : "Pin session"}');
    // There is one archive, for people who can control the chat: no personal
    // hide and no Restore (an archived chat is not in the list at all).
    expect(quickActions).toContain(
      'label={session.parentSessionId !== null ? archiveLabel : "Archive session"}',
    );
    expect(quickActions).not.toContain("Hide for me");
    expect(quickActions).not.toContain("Restore session");
    // A spawned row archives its workstream instead of offering nothing.
    expect(quickActions).not.toContain("parentSessionId === null");
    expect(quickActions).toContain("onArchive(target, true");
    // Session and Site rows share one placement and one tooltip button.
    expect(quickActions).toContain("RAIL_ROW_QUICK_ACTIONS_CLASS");
    expect(siteRow).toContain("RAIL_ROW_QUICK_ACTIONS_CLASS");
    expect(siteRow).toContain("<ContextMenuContent");
    expect(siteRow).toContain("RAIL_ROW_OVERFLOW_TRIGGER_CLASS");
    expect(shared).toContain("group-hover:opacity-100");
    expect(shared).toContain("group-focus-within:opacity-100");
    expect(shared).toContain("pointer-coarse:hidden");
    expect(shared).toContain("pointer-coarse:inline-flex");
    expect(shared).toContain("<TooltipContent");
    expect(quickActions).not.toContain("<DropdownMenu>");
    expect(overflow).toContain('data-session-actions-mode="overflow"');
    expect(overflow).toContain("RAIL_ROW_OVERFLOW_TRIGGER_CLASS");
  });

  test("keeps rail optimistic pin overrides out of the header projection", async () => {
    const list = await source("../../../packages/react/src/app/components/rail/session-list.tsx");
    expect(list).toContain("const serverSessions = useMemo");
    expect(list).toContain("const projected = serverSessions.find");
    const paginationKey = list.match(/const paginationKey = sessionPageKey\([\s\S]*?\n  \);/)?.[0];
    expect(paginationKey).toContain("rail.workspaceId");
    expect(paginationKey).toContain('hierarchyMode ? "tree" : "search"');
    expect(paginationKey).not.toContain("pinOverrides");
    expect(paginationKey).not.toContain("serverSessions");
  });

  test("loads the first page and older sessions independently in each project", async () => {
    const list = await source("../../../packages/react/src/app/components/rail/session-list.tsx");
    expect(list).toContain('sessionPaginationProjectGroup(null, "Default")');
    expect(list).toContain(
      'const pageSize = group.kind === "channel" ? SESSION_GROUP_VISIBLE_STEP : 50;',
    );
    expect(list).toContain("includePinned: false");
    expect(list).toContain('if (!channelMode || search || browseStatus === "archived") return;');
    expect(list).toContain("void loadMoreInGroup(group);");
    expect(list).toContain("sessionPaginationProjectGroup(section.channelId, section.name)");
    expect(list).toMatch(/\(!channelMode \|\| search\)\s*&&\s*workspacePagination/);
  });

  test("bounds rendered groups independently of cached pages and keyboard navigation", async () => {
    const list = await source("../../../packages/react/src/app/components/rail/session-list.tsx");
    expect(list).toMatch(
      /sessionGroupWindowNodes\(\s*nodes,\s*visibleCountForGroup\(key\),\s*activeSessionId,/,
    );
    expect(list).toContain(
      "visibleForestRows(visibleForest, expanded, activeSessionId, runsRevealed)",
    );
    expect(list).toContain("visibleNodes={visibleNodesForGroup(");
    expect(list).toContain("Show ${revealCount} more");
  });

  test("fills spare rail height before offering Show more", async () => {
    const list = await source("../../../packages/react/src/app/components/rail/session-list.tsx");
    // The window is the manual step plus a measured fill, and fill loads stay quiet.
    expect(list).toContain("baseCountForGroup(key) + fillCountForGroup(key)");
    expect(list).toContain("planSessionGroupFill(targets, counts, freeRows, shrink)");
    expect(list).toContain('list?.closest<HTMLElement>("[data-rail-scroll-viewport]")');
    // Fill counts sessions; only a restored window still loading reads past folded runs.
    expect(list).toContain("const deepScan = restored && target.loaded < target.base;");
    expect(list).toContain(
      "void loadMoreInGroup(target.group, false, visible - target.loaded, false, deepScan);",
    );
  });

  test("restores manual Show more windows when the rail remounts", async () => {
    const list = await source("../../../packages/react/src/app/components/rail/session-list.tsx");
    expect(list).toContain("readSessionGroupWindows(groupWindowMemoryId, paginationKey)");
    expect(list).toContain(
      "writeSessionGroupWindows(groupWindowMemoryId, paginationKey, groupWindows.counts)",
    );
    expect(list).toContain("sessionGroupWindowMemoryId(\n    context.accessContext.subjectId,");
    // Restored windows load their rows even with no spare height to fill.
    expect(list).toContain("const restored = target.base > SESSION_GROUP_VISIBLE_STEP;");
  });

  test("separates archive browsing and hydrates sparse creator groups", async () => {
    const list = await source("../../../packages/react/src/app/components/rail/session-list.tsx");
    expect(list).toContain("browseSessions.filter((session) => !session.archived)");
    expect(list).toContain('browseStatus === "archived" || session.archived');
    expect(list).toContain('label="Archived"');
    expect(list).toContain('sectionId="archived"');
    expect(list).toContain("allowNewSession={false}");
    expect(list).toContain(
      'if (browseGroupBy !== "creator" || search || browseStatus === "archived") return;',
    );
    expect(list).toContain('group.kind === "archived" ? {} : { sortBy: browseSortBy }');
  });

  test("hands keyboard focus across optimistic project-move remounts", async () => {
    const list = await source("../../../packages/react/src/app/components/rail/session-list.tsx");
    expect(list).toContain('void onMoveToChannel(session, channel.id, "actions")');
    // Default (channel id null) is the first row of the same project list.
    expect(list).toContain('[{ id: null, name: "Default" }, ...channels].map');
    expect(list).toContain("pendingSessionFocus.current = {");
    expect(list).toContain("if (!remountSelection.current) return;");
    expect(list).toContain("event.preventDefault();");
    expect(list).toContain("pending.settled = true;");
    expect(list).toContain("setFocusRestoreRevision((current) => current + 1)");
  });

  test("reconciles the open session project without regressing an owned optimistic move", async () => {
    const list = await source("../../../packages/react/src/app/components/rail/session-list.tsx");
    const move = await source("../../../packages/react/src/app/lib/session-channel-move.tsx");
    const route = await source("../../../packages/react/src/app/routes/session.tsx");
    const appContext = [
      await source("context.tsx"),
      await source("../../../packages/react/src/app/app-state.tsx"),
    ].join("\n");
    const lineageHook = await source("../../../packages/react/src/hooks/use-session-lineage.ts");
    expect(list).toContain("applySessionChannelProjection(pinProjected, projected)");
    expect(list).toContain("channelMoveOverrides.has(openSessionId)");
    expect(list).toContain("const promise = readSessionChannelMovePoint(");
    expect(list).toContain("sessionClient,");
    expect(list).toContain("sessionChannelProjectionAuthority.replace(");
    expect(list).toContain("rootReadGeneration");
    expect(list).toContain("globalPinsReadGeneration");
    expect(list).toContain("pinsChannelProjectionOwner");
    expect(list).toContain("lineageChannelProjectionOwner");
    expect(list).toContain("beginRead: context.sessionChannelProjectionAuthority.beginRead");
    expect(list).toContain("activeLineage.readGeneration");
    expect(lineageHook).toContain("getSessionLineage(workspaceId, sessionId, {");
    expect(lineageHook).toContain("onRequestStart: (sharedReadGeneration) => {");
    expect(appContext).toContain(
      "createOpenGeniClient(sessionChannelProjectionAuthority.beginRead)",
    );
    expect(list).toContain(
      "const lineageProjected = context.sessionChannelProjectionAuthority.project(",
    );
    expect(list).toContain("currentListChannelEvidence");
    expect(list).toContain("sessionChannelProjectionAuthority.project(");
    expect(list).toContain("authoritativeSessionContinuationChannels(");
    expect(list).toContain("pageReadGeneration");
    expect(list).not.toContain("replace(owner, channelAuthoritySessions)");
    expect(list).not.toContain("replace(owner, listedSessions)");
    expect(list).toContain(
      "applySessionRailProjection(lineageProjected, projected, { channelOwned })",
    );
    expect(list).toContain("sessionChannelProjectionAuthority.owns(authoritative)");
    expect(list).toContain("sessionChannelProjectionAuthority.clear(owner)");
    expect(list).toContain("sessionChannelProjectionAuthority.beginMove(");
    expect(list).toContain("sessionChannelProjectionAuthority.ownsMove(");
    expect(list).toContain("sessionChannelProjectionAuthority.recordMove(");
    expect(list).toContain('if (disposition === "rejected")');
    expect(list).not.toContain('if (disposition === "verification-required")');
    expect(list).toContain("await verifySessionChannelMove(session.id, operation)");
    expect(list).toContain("sessionChannelProjectionAuthority.finishMove(");
    expect(list).toContain("context.client.updateSessionChannel(");
    expect(list).not.toContain("moveSession: requestMoveSession");
    expect(list).not.toContain("await requestMoveSession(");
    expect(list).not.toContain("const movingSessions = useRef(");
    expect(list).not.toContain("const channelMoveOperation = useRef(");
    expect(list).toContain("useSyncExternalStore(");
    expect(list).toContain("subscribe,");
    expect(list).toContain("getRevision");
    expect(list).toContain("acceptedChannelReadRevision");
    expect(list).toContain("subscribe((accepted) =>");
    expect(list).toContain("override?.committed");
    expect(list).toContain("applySessionChannelProjection(current, accepted)");
    expect(list).toContain("reconcileSessionChannelMovePointRead(");
    expect(list).toContain("reconcileSessionChannelMoves(current, channelAuthoritySessions)");
    expect(list).not.toContain("reconcileSessionChannelMoves(current, listedSessions)");
    expect(list).toContain("requestError.status === 404");
    expect(list).toContain("sessionChannelProjectionAuthority.beginDetailRead(");
    expect(list).toContain("sessionChannelProjectionAuthority.finishDetailReads(detailReadOwner)");
    expect(move).toContain("getSession(workspaceId, sessionId, {");
    expect(move).toContain("fresh: true");
    expect(move).toContain("onRequestStart");
    expect(route).toContain("readRevision: sessionReadRevision");
    expect(route).toContain("readGeneration: sessionReadGeneration");
    expect(route).toContain("sessionChannelProjectionAuthority.beginDetailRead(");
    expect(route).toContain("sessionChannelProjectionAuthority.finishDetailReads(");
    expect(route).toContain("sessionChannelProjectionAuthority.recordRead(");
    expect(route).toContain(
      "const accepted = context.sessionChannelProjectionAuthority.recordRead(",
    );
    expect(route).toContain("mergeSessionDetailReadProjection(");
    expect(route).toContain("sessionReadGeneration,\n        accepted,");
    expect(route).toContain('context.sessionChannelProjectionAuthority,\n        "live"');
  });

  test("keeps creator grouping while removing the retired creator/date filter controls", async () => {
    const list = await source("../../../packages/react/src/app/components/rail/session-list.tsx");
    expect(list).toContain("const creatorSessions = useMemo");
    expect(list).toContain("sessionCreatorLabelMap(\n        creatorSessions.map(");
    // Creator groups name people frozen without a label instead of their id.
    expect(list).toContain("useCreatorLabelResolver(");
    expect(list).not.toContain("Date filter field");
    expect(list).not.toContain("Filter by</DropdownMenuLabel>");
    expect(list).toContain("archiveStatus: browseStatus");
    expect(list).toContain("sortBy: browseSortBy");
    expect(list).toContain("onClick={openSearchDialog}");
    // Search opens the command menu, whose "Search messages" action leads to
    // full-history search; the menu returns focus to its opener itself.
    expect(list).toContain(
      "const openSearchDialog = useCallback(() => requestCommandMenu(windowEvents), [windowEvents]);",
    );
    expect(list).not.toContain('"Selected"');
    expect(list).toContain("{ creatorLabels }");
    expect(list).toContain("sessionBrowseResultCount(browseSessions, hierarchyMode)");
  });

  test("the rail owns the lazy search dialog across conversation navigation", async () => {
    const rail = await source("../../../packages/react/src/app/components/rail/rail-context.tsx");
    expect(rail).toContain('lazy(() => import("../session/session-search-dialog"))');
    expect(rail).toContain("windowEvents.addEventListener(OPEN_SESSION_SEARCH_EVENT, open)");
    expect(rail).toContain("windowEvents.removeEventListener(OPEN_SESSION_SEARCH_EVENT, open)");
    expect(rail).toContain("detail?.workspaceId !== workspaceId");
    expect(rail.match(/<SessionSearchDialog\b/g)).toHaveLength(1);
    expect(rail).toContain("key={`${appContext.accessContext.subjectId}:${workspaceId}`}");
    expect(rail).toContain("workspaceId={workspaceId}");
    expect(rail).toContain("open={searchOpen}");
    expect(rail).toContain("onOpenChange={changeSearchOpen}");
  });

  test("the retired client-side queue model is gone", async () => {
    expect(await Bun.file(`${import.meta.dir}/lib/queue.ts`).exists()).toBe(false);
  });

  // A Codex remote-compaction chat whose ChatGPT plan was disconnected used to
  // show "Connect a model" with nothing to pick: the picker and the
  // unavailable-model replacement were limited to Codex models.
  test("a Codex chat's picker and model replacement offer every model", async () => {
    const route = await source("../../../packages/react/src/app/routes/session.tsx");
    const picker = route.slice(
      route.indexOf("<ModelPicker"),
      route.indexOf("/>", route.indexOf("<ModelPicker")),
    );
    expect(picker).toContain("rows={modelCatalog.rows}");
    expect(picker).not.toContain("codexOnly");
    const replacement = route.slice(
      route.indexOf("unavailableModelReplacement({"),
      route.indexOf("})", route.indexOf("unavailableModelReplacement({")),
    );
    expect(replacement).toContain("rows: modelCatalog.rows");
    expect(replacement).not.toContain("codexOnly");
    const mobile = await source("../../mobile/app/session/[id].tsx");
    expect(mobile).not.toContain("codexOnly");
  });
});
