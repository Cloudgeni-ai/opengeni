import { coerceReasoningEffortForModel, compactModelPill } from "@opengeni/react/model-policy";
import { useOpenGeniText } from "@opengeni/react/messages";
import { useShowPurchasePrompts } from "@opengeni/react/app/lib/purchase-presentation";
import { newConversationErrorMessage } from "@opengeni/react/session";
import {
  homeSessionSections,
  scheduledTaskIdOf,
  sessionDisplayTitle,
} from "@opengeni/react/session-list-model";
import type { ChatSession, LatencyMode, ReasoningEffort } from "@opengeni/sdk";
import { useNativeFileAttachments } from "@opengeni/react-native";
import {
  AttachmentChips,
  BAR_MAX_FONT_SCALE,
  Button,
  ComposerPill,
  composerRestingBottom,
  HEADING_MAX_FONT_SCALE,
  KeyboardLiftColumn,
  ModelPickerSheet,
  fontStyle,
  ModelMark,
  Icon,
  SectionLabel,
  SessionComposer,
  SessionRowList,
  useNativeKeyboardFrame,
  useNativeTimelineTheme,
} from "@opengeni/react-native/timeline";
import { Stack, router, useFocusEffect } from "expo-router";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
} from "react";
import {
  ActivityIndicator,
  Platform,
  Pressable,
  RefreshControl,
  ScrollView,
  Text,
  View,
} from "react-native";
import * as Haptics from "expo-haptics";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useAccount, usePickAccount } from "@/account";
import { useAgentCall } from "@/call";
import { EMPTY_SESSION_LISTS, useSessionPinToggle, type SessionLists } from "@/session-pins";
import { accountMenuTitle } from "@/account-switching";
import { BrandMark } from "@/brand-mark";
import { useWorkspaceModelCatalog } from "@/model-catalog";
import {
  ComposerPlusMenu,
  NewSessionOptionChips,
  useNewSessionOptions,
} from "@/new-session-options";
import { MENU_ROWS } from "@/project-chats";
import { useHomeDraftSync } from "@/new-session-draft-sync";
import { createSessionFromDraft } from "@/new-session-create";
import { SignInScreen } from "@/sign-in-screen";
import { AppThemeProvider } from "@/theme";
import { useComposerVoice } from "@/voice";
import { useAiConsent } from "@/ai-consent";
import { isAiConsentRequired } from "@/ai-consent-gate";
import { AccountMenuButton, WorkspaceSwitcherTitle } from "@/workspace-switcher";
import { openOnWeb, webPaths } from "@/web-links";
import { rememberPendingPrompt } from "@/pending-prompt";
import { TabScreen, useTabBarSteppedAside } from "@/app-tab-bar";
import { contentBottomOffset } from "@/app-tabs";
import {
  HOME_COMPOSER_BOTTOM_INSET,
  homeListBottomPadding,
  homeListsFromCache,
  homeListsOnScreen,
  homeWelcomeVisible,
  type HomeListsSnapshot,
} from "@/home-layout";
import { openSessionsDrawer } from "@/sessions-drawer";

export default function HomeScreen() {
  return (
    <AppThemeProvider>
      <Gate />
    </AppThemeProvider>
  );
}

/* Signed out: the web sign-in. Signed in: the home canvas. */
function Gate() {
  const { status, account } = useAccount();
  const theme = useNativeTimelineTheme();
  if (status === "signedOut") {
    return (
      <>
        <Stack.Screen options={{ headerShown: false }} />
        {/* Keyed by account: picking another account from its list starts over for it. */}
        <SignInScreen key={account?.id ?? "new"} target={account} />
      </>
    );
  }
  if (status === "loading") {
    return (
      <>
        <Stack.Screen options={{ headerShown: false }} />
        <View
          style={{
            flex: 1,
            alignItems: "center",
            justifyContent: "center",
            backgroundColor: theme.colors.bg,
          }}
        >
          <ActivityIndicator />
        </View>
      </>
    );
  }
  return <Home key={account?.id} />;
}

/* Home: the person's chats (Pinned, then Recent) fill the screen and scroll,
   and the new-chat composer sits at the bottom within thumb reach, just above
   the tab bar, as the chat screen's composer does. With the keyboard up the
   bar steps aside and the composer rides on the keyboard. The welcome line
   is only for a workspace with no chats yet. The rail lives behind the menu. */
function Home() {
  const t = useOpenGeniText();
  const showPurchasePrompts = useShowPurchasePrompts();
  // A refused first message says why in the stock new chat's words; in the iOS
  // app without a way to buy what's missing.
  const createFailure = (caught: unknown) =>
    newConversationErrorMessage(
      t,
      caught instanceof Error ? caught : new Error(String(caught)),
      showPurchasePrompts,
    );
  const theme = useNativeTimelineTheme();
  const c = theme.colors;
  const insets = useSafeAreaInsets();
  // The chat screen's keyboard handling: on iOS the column holding the list
  // and the composer ends at the keyboard, frame by frame, so the composer
  // sits right on it, swipe-to-dismiss included.
  const keyboardFrame = useNativeKeyboardFrame();
  const liftFrame = Platform.OS === "android" ? null : keyboardFrame;
  const keyboardShown = useTabBarSteppedAside();
  // The tab bar under the column: covered by the keyboard on iOS, left out on
  // Android while the keyboard is up.
  const barOffset = contentBottomOffset({
    android: Platform.OS === "android",
    keyboardShown,
    bottomInset: insets.bottom,
  });
  // The column and the composer must agree on the composer's resting room.
  const restingBottom = composerRestingBottom({
    floating: true,
    ios: Platform.OS === "ios",
    bottomInset: HOME_COMPOSER_BOTTOM_INSET,
  });
  const [composerHeight, setComposerHeight] = useState(0);
  const {
    account,
    accounts,
    adapters,
    chatLists: { cachedLists, rememberLists, rememberSessionRow, subscribeLists },
    client,
    config,
    models,
    workspaceId,
    workspaces,
    accessContext,
    error,
    reload,
  } = useAccount();
  const pickAccount = usePickAccount();
  // The chats with the workspace they belong to and whether they are known
  // (cached or loaded), so the welcome line shows only for a workspace that
  // truly has none, never flashes in before the list arrives, and a
  // workspace switch never shows or saves one workspace's chats under another.
  const [snapshot, setSnapshot] = useState<HomeListsSnapshot<SessionLists>>(() =>
    homeListsFromCache(workspaceId, cachedLists(workspaceId).home, EMPTY_SESSION_LISTS),
  );
  const { lists, known: listKnown } = homeListsOnScreen(snapshot, workspaceId, () =>
    homeListsFromCache(workspaceId, cachedLists(workspaceId).home, EMPTY_SESSION_LISTS),
  );
  // Only a pull shows the refresh spinner; focus refreshes are quiet so the
  // composer never jumps when you come back to this screen.
  const [pulling, setPulling] = useState(false);
  const [draft, setDraft] = useState("");
  const [creating, setCreating] = useState(false);
  const [listError, setListError] = useState<string | null>(null);
  // The workspace on screen now, so a load that finishes after a switch
  // never lands its list (or an empty welcome) in the next workspace.
  const shownWorkspace = useRef(workspaceId);
  shownWorkspace.current = workspaceId;
  // Change the chats of the workspace in use. An update for a workspace no
  // longer on screen (a late pin, a cache notice) is dropped.
  const setLists = useCallback<Dispatch<SetStateAction<SessionLists>>>(
    (action) =>
      setSnapshot((previous) => {
        if (shownWorkspace.current !== workspaceId) return previous;
        const base = homeListsOnScreen(previous, workspaceId, () =>
          homeListsFromCache(workspaceId, cachedLists(workspaceId).home, EMPTY_SESSION_LISTS),
        );
        const next = typeof action === "function" ? action(base.lists) : action;
        if (base === previous && next === previous.lists) return previous;
        return { ...base, lists: next };
      }),
    [cachedLists, workspaceId],
  );

  const load = useCallback(async () => {
    if (!workspaceId) return;
    try {
      // Top-level conversations only, as web's home: sub-agents are reached from
      // their parent and would otherwise crowd the list.
      // The page also carries every pin, which leads the list as on web.
      // Enough for every pin plus a screenful of recent work below them.
      // Runs of one automation are one row, as in the sidebar, so an automation
      // that runs often can't fill the page.
      const page = await client.listSessionPage(workspaceId, { limit: 24, ...MENU_ROWS });
      const next = { pinned: page.pinned, sessions: page.sessions };
      rememberLists(workspaceId, { home: next });
      if (shownWorkspace.current !== workspaceId) return;
      setSnapshot({ workspaceId, lists: next, known: true });
      setListError(null);
    } catch (caught) {
      if (shownWorkspace.current !== workspaceId) return;
      setListError(caught instanceof Error ? caught.message : String(caught));
    }
  }, [client, rememberLists, workspaceId]);

  // A workspace switch shows that workspace's last list at once.
  useEffect(() => {
    setSnapshot((previous) =>
      previous.workspaceId === workspaceId
        ? previous
        : homeListsFromCache(workspaceId, cachedLists(workspaceId).home, EMPTY_SESSION_LISTS),
    );
    if (!workspaceId) return;
    // A chat open above this screen keeps its row here current, so coming back
    // shows the list already in order instead of reordering under a tap.
    return subscribeLists(workspaceId, (next) => {
      if (next.home) setLists(next.home);
    });
  }, [cachedLists, subscribeLists, workspaceId, setLists]);

  useFocusEffect(
    useCallback(() => {
      void load();
    }, [load]),
  );

  // The new session's model: the person's pick in this workspace, else the
  // deployment default when this workspace can use it, else its first usable one.
  const catalog = useWorkspaceModelCatalog(workspaceId);
  const [picked, setPicked] = useState<{
    workspaceId: string | null;
    model: string | null;
    effort: ReasoningEffort | null;
    latencyMode: LatencyMode;
  }>({ workspaceId: null, model: null, effort: null, latencyMode: "standard" });
  const [pickerOpen, setPickerOpen] = useState(false);
  const selectable = catalog.rows.filter((row) => row.selectable);
  const preset = catalog.defaultSelection;
  const fallbackModel =
    selectable.find((row) => row.id === preset?.model)?.id ??
    selectable.find((row) => row.id === config?.defaultModel)?.id ??
    selectable[0]?.id ??
    null;
  const ownPick = picked.workspaceId === workspaceId ? picked : null;
  const model = ownPick?.model ?? fallbackModel;
  const chosenEffort =
    ownPick?.effort ??
    (preset && preset.model === model ? preset.reasoningEffort : null) ??
    ((config?.defaultReasoningEffort ?? null) as ReasoningEffort | null);
  // The deployment's effort may belong to another model, and the API refuses
  // one this model does not offer.
  const modelRow = catalog.rows.find((row) => row.id === model);
  const effort =
    chosenEffort && modelRow
      ? coerceReasoningEffortForModel(modelRow.catalog, chosenEffort)
      : chosenEffort;
  const latencyMode = ownPick?.latencyMode ?? "standard";
  // One choice reports model, effort and latency in a row: each patch builds
  // on the previous one, or a later patch would restore the old model.
  const pick = (patch: Partial<Omit<typeof picked, "workspaceId">>) =>
    setPicked((current) => ({
      ...(current.workspaceId === workspaceId
        ? current
        : { workspaceId, model, effort, latencyMode }),
      ...patch,
    }));
  const pill = model ? compactModelPill(t, models, model, effort) : null;
  const sections = useMemo(
    () =>
      homeSessionSections(t, lists.sessions, lists.pinned, HOME_RECENT_LIMIT, undefined, {
        groupRuns: true,
      }),
    [t, lists],
  );
  // Pinning an automation's row takes its newest run out; the read puts the others back.
  const reloadChats = useCallback(() => void load(), [load]);
  const togglePin = useSessionPinToggle({ client, workspaceId, setLists, onSettled: reloadChats });
  const showRuns = useCallback((session: ChatSession) => {
    const id = scheduledTaskIdOf(session);
    if (!id) return;
    router.push({ pathname: "/runs/[id]", params: { id, title: sessionDisplayTitle(session) } });
  }, []);
  const chatCount = sections.pinned.length + sections.recent.length;
  const hasChats = chatCount > 0;
  // Home opens on the person's chats: the welcome line is for an empty workspace.
  const welcome = homeWelcomeVisible({ listKnown, chatCount });
  useEffect(() => {
    // Only the snapshot of the workspace in use is saved, under its own workspace.
    const own = snapshot.workspaceId;
    if (
      own &&
      own === workspaceId &&
      (snapshot.lists.pinned.length > 0 || snapshot.lists.sessions.length > 0)
    ) {
      rememberLists(own, { home: snapshot.lists });
    }
  }, [rememberLists, snapshot, workspaceId]);

  // The new chat's photos and files upload to the workspace as they are picked.
  const attachments = useNativeFileAttachments({
    client,
    workspaceId: workspaceId ?? "",
    sessionId: "new-session",
    files: adapters.files,
    crypto: adapters.crypto,
  });
  const options = useNewSessionOptions(workspaceId);
  // The draft is saved to the server as web's is, so it survives leaving the
  // screen, relaunching, and continues on another device or the web.
  const draftSync = useHomeDraftSync({
    client,
    workspaceId,
    text: draft,
    setText: setDraft,
    model,
    effort,
    latencyMode,
    modelProvided: ownPick !== null,
    applyModel: (nextModel, nextEffort, nextLatency) =>
      setPicked({
        workspaceId,
        model: nextModel,
        effort: nextEffort,
        latencyMode: nextLatency,
      }),
    options,
    attachments,
    suspend: creating,
  });
  const voice = useComposerVoice({ workspaceId, value: draft, setValue: setDraft, scope: "home" });
  const attached = attachments.readyResources.length > 0;
  const canCreate =
    Boolean(workspaceId) &&
    !creating &&
    (Boolean(draft.trim()) || attached) &&
    !attachments.uploading &&
    !attachments.hasUnresolved &&
    // A chat whose machine is offline is never sent somewhere else.
    !options.runsOnAttention;

  const consent = useAiConsent();
  // `retried`: the one Send again after the server asked for permission and the person gave it.
  const create = async (retried = false) => {
    const text = draft.trim();
    if (!workspaceId || !canCreate) return;
    // Not now keeps the draft and sends nothing.
    if (!(await consent.ensure())) return;
    setCreating(true);
    const sentAt = new Date().toISOString();
    let again = false;
    try {
      // The exact snapshot being sent; acknowledged once the session exists.
      const flushed = await draftSync.flushForSend().catch(() => null);
      const chosen = options.request();
      // Names the draft this Send was composed in. Once the chat is accepted
      // the server clears that draft, unless another device saved a newer one.
      const created = await createSessionFromDraft(
        client,
        workspaceId,
        {
          // A file-only message still says what it carries, as the web composer does.
          initialMessage: text || "See the attached files.",
          ...(model ? { model } : {}),
          ...(effort ? { reasoningEffort: effort } : {}),
          ...(latencyMode !== "standard" ? { latencyMode } : {}),
          ...(chosen.visibility ? { visibility: chosen.visibility } : {}),
          ...(chosen.targetSandboxId ? { targetSandboxId: chosen.targetSandboxId } : {}),
          ...(chosen.sandboxBackend ? { sandboxBackend: chosen.sandboxBackend } : {}),
          ...(chosen.channelId ? { channelId: chosen.channelId } : {}),
          ...(chosen.excludedMcpServerIds
            ? { excludedMcpServerIds: chosen.excludedMcpServerIds }
            : {}),
          resources: [...chosen.resources, ...attachments.readyResources],
        },
        flushed?.revision ?? null,
      );
      rememberPendingPrompt(client, workspaceId, created.id, {
        text: text || "See the attached files.",
        sentAt,
        resources: [...chosen.resources, ...attachments.readyResources],
      });
      // The new chat leads the lists before anyone comes back to them.
      rememberSessionRow(created, { created: true });
      // The draft is the server's now. Settling its saved copy starts here, before
      // the composer empties, but needn't hold the chat back.
      if (flushed) void draftSync.acknowledgeConsumed(flushed).catch(() => null);
      setDraft("");
      attachments.clear();
      options.reset();
      router.push(`/session/${created.id}`);
    } catch (caught) {
      // Permission withdrawn elsewhere: ask again, and send once more only if allowed.
      if (!retried && isAiConsentRequired(caught)) again = await consent.refused();
      else setListError(createFailure(caught));
    } finally {
      setCreating(false);
    }
    if (again) await create(true);
  };

  // A call from the empty composer starts a new conversation as a call, with
  // the chosen model and options, then opens it beneath the call screen.
  const agentCall = useAgentCall();
  const [calling, setCalling] = useState(false);
  const startCall = async () => {
    if (!workspaceId || calling || creating || options.runsOnAttention) return;
    // Before the conversation exists: Not now starts nothing.
    if (!(await consent.ensure())) return;
    setCalling(true);
    void Haptics.selectionAsync();
    try {
      const chosen = options.request();
      const created = await client.createSession(workspaceId, {
        startMode: "realtime",
        ...(model ? { model } : {}),
        ...(effort ? { reasoningEffort: effort } : {}),
        ...(latencyMode !== "standard" ? { latencyMode } : {}),
        ...(chosen.visibility ? { visibility: chosen.visibility } : {}),
        ...(chosen.targetSandboxId ? { targetSandboxId: chosen.targetSandboxId } : {}),
        ...(chosen.sandboxBackend ? { sandboxBackend: chosen.sandboxBackend } : {}),
        ...(chosen.channelId ? { channelId: chosen.channelId } : {}),
        ...(chosen.excludedMcpServerIds
          ? { excludedMcpServerIds: chosen.excludedMcpServerIds }
          : {}),
        ...(chosen.resources.length ? { resources: chosen.resources } : {}),
      });
      options.reset();
      router.push(`/session/${created.id}`);
      agentCall.callSession(created.id);
    } catch (caught) {
      setListError(createFailure(caught));
    } finally {
      setCalling(false);
    }
  };

  const problem = error?.message ?? listError;
  // Where the chat would run is offline: say so above the composer, as web does.
  const notice = problem ?? options.runsOnAttention;
  const servers = new Set(accounts.map((each) => each.baseUrl)).size;
  return (
    <>
      <Stack.Screen
        options={{
          headerShown: true,
          headerStyle: { backgroundColor: c.bg },
          headerShadowVisible: true,
          headerTitle: HeaderWorkspaceTitle,
          headerTitleAlign: "center",
          headerLeft: HeaderMenuButton,
          headerRight: HeaderRightButtons,
          // iOS: real bar button items, so the system draws its own glass in
          // light and dark (custom views get a tinted capsule that reads wrong).
          ...(Platform.OS === "ios"
            ? {
                unstable_headerLeftItems: () => [
                  {
                    type: "button" as const,
                    label: "Sessions",
                    accessibilityLabel: "Open sessions",
                    icon: { type: "sfSymbol" as const, name: "line.3.horizontal" },
                    onPress: () => openSessionsDrawer(),
                  },
                ],
                unstable_headerRightItems: () => [
                  {
                    type: "button" as const,
                    label: "Search",
                    accessibilityLabel: "Search chats and workspaces",
                    icon: { type: "sfSymbol" as const, name: "magnifyingglass" },
                    onPress: openSearch,
                  },
                  {
                    type: "menu" as const,
                    label: "Account",
                    accessibilityLabel: account
                      ? `Accounts and settings, signed in as ${account.email}`
                      : "Accounts and settings",
                    icon: { type: "sfSymbol" as const, name: "person.crop.circle" },
                    menu: {
                      items: [
                        {
                          type: "submenu" as const,
                          label: "Accounts",
                          inline: true,
                          items: accounts.map((each) => ({
                            type: "action" as const,
                            label: accountMenuTitle(each, servers),
                            state: each.id === account?.id ? ("on" as const) : ("off" as const),
                            onPress: () => pickAccount(each.id),
                          })),
                        },
                        {
                          type: "action" as const,
                          label: "Add account",
                          icon: { type: "sfSymbol" as const, name: "person.badge.plus" },
                          onPress: () => router.push("/add-account"),
                        },
                        {
                          type: "action" as const,
                          label: "Settings",
                          icon: { type: "sfSymbol" as const, name: "gearshape" },
                          onPress: () => router.push("/settings"),
                        },
                      ],
                    },
                  },
                ],
              }
            : {}),
        }}
      />
      <TabScreen tab="chats">
        <KeyboardLiftColumn
          frame={liftFrame}
          restingBottom={restingBottom}
          keyboardBottomOffset={barOffset}
          style={{ flex: 1, backgroundColor: c.bg }}
        >
          <ScrollView
            style={{ flex: 1 }}
            keyboardShouldPersistTaps="handled"
            keyboardDismissMode="interactive"
            refreshControl={
              <RefreshControl
                refreshing={pulling}
                onRefresh={() => {
                  setPulling(true);
                  void reload()
                    .then(load)
                    .finally(() => setPulling(false));
                }}
              />
            }
            contentContainerStyle={{
              flexGrow: 1,
              paddingHorizontal: 16,
              paddingTop: 8,
              // The list ends above the composer that floats over its bottom.
              paddingBottom: homeListBottomPadding(composerHeight),
            }}
          >
            {welcome ? (
              // An empty workspace: one calm line in the middle of the room
              // above the composer.
              <View style={{ flex: 1, justifyContent: "center", paddingBottom: 24 }}>
                <Text
                  accessibilityRole="header"
                  maxFontSizeMultiplier={HEADING_MAX_FONT_SCALE}
                  style={{
                    ...fontStyle(theme, 600),
                    fontSize: 24,
                    lineHeight: 32,
                    letterSpacing: -0.6,
                    color: c.fg,
                    textAlign: "center",
                  }}
                >
                  What can I help with?
                </Text>
              </View>
            ) : null}
            {accessContext && workspaces.length === 0 && account ? (
              <View style={{ marginTop: 16, alignItems: "center", gap: 12 }}>
                <Text
                  style={{
                    ...fontStyle(theme),
                    fontSize: 14,
                    lineHeight: 20,
                    color: c["fg-muted"],
                    textAlign: "center",
                  }}
                >
                  You aren't in a workspace yet. Create an organization on the web, then pull to
                  refresh.
                </Text>
                <Button
                  label="Open Opengeni on the web"
                  icon="external-link"
                  onPress={() => openOnWeb(account.baseUrl, webPaths.home())}
                />
              </View>
            ) : null}
            {sections.pinned.length > 0 ? (
              <View>
                <SectionLabel>Pinned</SectionLabel>
                <SessionRowList
                  sessions={sections.pinned}
                  models={models}
                  avatarClient={client}
                  onOpen={(sessionId) => router.push(`/session/${sessionId}`)}
                  onTogglePin={(session) => void togglePin(session)}
                />
              </View>
            ) : null}
            {sections.recent.length > 0 ? (
              <View style={{ marginTop: sections.pinned.length > 0 ? 28 : 0 }}>
                <SectionLabel>Recent</SectionLabel>
                <SessionRowList
                  sessions={sections.recent}
                  models={models}
                  avatarClient={client}
                  onOpen={(sessionId) => router.push(`/session/${sessionId}`)}
                  onTogglePin={(session) => void togglePin(session)}
                  onShowRuns={showRuns}
                />
              </View>
            ) : null}
            {hasChats ? <AllSessionsRow /> : null}
          </ScrollView>
          <SessionComposer
            floating
            // The column already clears the keyboard on iOS.
            liftWithKeyboard={!liftFrame}
            keyboardBottomOffset={barOffset}
            bottomInset={HOME_COMPOSER_BOTTOM_INSET}
            onHeightChange={(height) => setComposerHeight(Math.round(height))}
            value={draft}
            onChangeText={setDraft}
            onSend={() => void create()}
            canSend={canCreate}
            sending={creating}
            placeholder="Ask anything"
            voice={voice}
            call={
              workspaceId
                ? {
                    onPress: () => void startCall(),
                    busy: calling,
                    disabled: creating || Boolean(options.runsOnAttention),
                  }
                : undefined
            }
            onPasteImages={(files) => void attachments.addFiles(files)}
            renderLeading={() => (
              <ComposerPlusMenu
                onTakePhoto={
                  attachments.takePhoto ? () => void attachments.takePhoto?.() : undefined
                }
                onPickImages={() => void attachments.pickImages()}
                onPickFiles={() => void attachments.pickDocuments()}
                options={options}
              />
            )}
            // A refused Send, a failed list or an offline machine says why right above the composer.
            above={
              notice ? (
                <Text
                  style={{
                    ...fontStyle(theme),
                    fontSize: 13,
                    lineHeight: 18,
                    color: problem ? c["status-failed"] : c["fg-muted"],
                    paddingHorizontal: 4,
                  }}
                >
                  {notice}
                </Text>
              ) : null
            }
            header={
              <>
                <NewSessionOptionChips options={options} />
                <AttachmentChips attachments={attachments} />
              </>
            }
            options={
              pill ? (
                <ComposerPill
                  label={pill.name}
                  detail={pill.effort}
                  fast={latencyMode === "fast"}
                  ultrafast={latencyMode === "ultrafast"}
                  leading={<ModelMark model={model ?? ""} size={14} color={c.fg} />}
                  onPress={() => {
                    catalog.refresh();
                    setPickerOpen(true);
                  }}
                />
              ) : null
            }
            optionsPending={!pill && catalog.models.length === 0 && catalog.error === null}
          />
        </KeyboardLiftColumn>
      </TabScreen>
      <ModelPickerSheet
        open={pickerOpen}
        onClose={() => setPickerOpen(false)}
        rows={catalog.rows}
        loading={catalog.loading && catalog.rows.length === 0}
        error={catalog.error}
        model={model ?? ""}
        keepVisible={fallbackModel ? [fallbackModel] : undefined}
        effort={effort ?? "medium"}
        latencyMode={latencyMode}
        groupPresentation={{
          opengeni_credits: {
            label: "Opengeni",
            icon: <BrandMark width={15} color={c["fg-subtle"]} />,
          },
        }}
        onModelChange={(next) => pick({ model: next })}
        onEffortChange={(next) => pick({ effort: next })}
        onLatencyModeChange={(next) => pick({ latencyMode: next })}
        onSelectionFeedback={() => void Haptics.selectionAsync()}
      />
    </>
  );
}

// Navigator chrome renders outside the screen tree, so it takes its own theme.
// The title names where a new chat goes (web's phone header shows the workspace
// in its rail); it falls back to the wordmark before workspaces load.
function HeaderWorkspaceTitle() {
  return (
    <AppThemeProvider>
      <WorkspaceTitleOrWordmark />
    </AppThemeProvider>
  );
}

function WorkspaceTitleOrWordmark() {
  const { workspace } = useAccount();
  return workspace ? <WorkspaceSwitcherTitle /> : <Wordmark />;
}

function HeaderMenuButton() {
  return (
    <AppThemeProvider>
      <MenuButton />
    </AppThemeProvider>
  );
}

/* Android and older iOS: the search and account buttons drawn by the app. */
function HeaderRightButtons() {
  return (
    <AppThemeProvider>
      <View style={{ flexDirection: "row", alignItems: "center" }}>
        <SearchButton />
        <AccountMenuButton />
      </View>
    </AppThemeProvider>
  );
}

/** Chat search across workspaces opens ready to type, as ⌘K does on the web. */
function openSearch() {
  openSessionsDrawer({ search: true });
}

function SearchButton() {
  const theme = useNativeTimelineTheme();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel="Search chats and workspaces"
      hitSlop={8}
      onPress={openSearch}
      style={{ width: 44, height: 44, alignItems: "center", justifyContent: "center" }}
    >
      <Icon name="search" size={20} color={theme.colors.fg} />
    </Pressable>
  );
}

/** Recent chats under the pins; everything else is one tap away. */
const HOME_RECENT_LIMIT = 15;

/* The end of the home list: every chat, with search and projects. */
function AllSessionsRow() {
  const theme = useNativeTimelineTheme();
  const c = theme.colors;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel="All sessions"
      onPress={() => openSessionsDrawer()}
      style={({ pressed }) => ({
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
        marginTop: 8,
        paddingHorizontal: 4,
        paddingVertical: 12,
        borderRadius: theme.radius.md,
        backgroundColor: pressed ? c.hover : "transparent",
      })}
    >
      <Text
        style={{
          ...fontStyle(theme, 500),
          flex: 1,
          fontSize: 14,
          lineHeight: 20,
          color: c["fg-muted"],
        }}
      >
        All sessions
      </Text>
      <Icon name="chevron-right" size={14} color={c["fg-subtle"]} />
    </Pressable>
  );
}

function MenuButton() {
  const theme = useNativeTimelineTheme();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel="Open sessions"
      hitSlop={8}
      onPress={() => openSessionsDrawer()}
      style={{ width: 44, height: 44, alignItems: "center", justifyContent: "center" }}
    >
      <Icon name="menu" size={20} color={theme.colors.fg} />
    </Pressable>
  );
}

function Wordmark() {
  const theme = useNativeTimelineTheme();
  return (
    <Text
      accessibilityRole="header"
      maxFontSizeMultiplier={BAR_MAX_FONT_SCALE}
      style={{
        ...fontStyle(theme, 600),
        fontSize: 18,
        letterSpacing: -0.3,
        color: theme.colors.fg,
      }}
    >
      Opengeni
    </Text>
  );
}
