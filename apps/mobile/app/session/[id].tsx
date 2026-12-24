import { compactModelPill, findPickerRow } from "@opengeni/react/model-policy";
import { subscriptionAccountProvider } from "@opengeni/react/subscription-account-model";
import { useOpenGeniText } from "@opengeni/react/messages";
import { NativeMenu, type MenuAction, type MenuComponentRef } from "@/native-menu";
import {
  CALL_ACTION,
  chatHeaderShowsReturnToCall,
  chatHeaderTitleInset,
  chatHeaderTitleStatus,
  chatMenuCallActions,
} from "@/chat-header";
import { sessionDisplayTitle } from "@opengeni/react/session-list-model";
import {
  ADMIN_ACCESS_DURATIONS,
  ADMIN_ACCESS_GRANT_DESCRIPTION,
  endsText,
  type AdminAccessDuration,
} from "@opengeni/react/session-admin-access-model";
import { useUnavailableModelReplacement } from "@opengeni/react-native";
import {
  ComposerPill,
  fontStyle,
  Icon,
  ModelMark,
  ModelPickerSheet,
  NativeSessionScreen,
  SessionActionsButton,
  SessionHeaderTitle,
  useNativeSessionIdentity,
  useNativeTimelineTheme,
  type NativeInChatConnectOptions,
} from "@opengeni/react-native/timeline";
import { createWebMarkdownRenderer } from "@opengeni/react-native/timeline/markdown";
import { createNativePreviewRenderers } from "@opengeni/react-native/timeline/previews";
import {
  openGeniConsolePath,
  resolveOpenGeniLinkTarget,
  type OpenGeniLinkTarget,
} from "@opengeni/sdk";
import { desktopAppReturnUrl } from "@opengeni/contracts/desktop-app";
import AsyncStorage from "@react-native-async-storage/async-storage";
import type { InteractiveAnswerStore } from "@opengeni/react/interactive-answer-model";
import * as Haptics from "expo-haptics";
import * as SecureStore from "expo-secure-store";
import * as WebBrowser from "expo-web-browser";
import { Stack, router, useFocusEffect, useLocalSearchParams } from "expo-router";
import {
  cloneElement,
  isValidElement,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactElement,
} from "react";
import { Alert, Linking, Platform, Pressable, Share, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useAccount } from "@/account";
import { useAiConsentGatedSession } from "@/ai-consent";
import { useChatSession } from "@/chat-session";
import { BrandMark } from "@/brand-mark";
import { useAgentCall } from "@/call";
import {
  pinCallSession,
  rememberOpenedSession,
  unpinCallSession,
  useOutsideCallPreferences,
} from "@/call-preferences";
import { copyText } from "@/clipboard";
import { markSessionInboxRead, noteChatShown, useSessionRepliesMute } from "@/notifications";
import { useChatShown } from "@/chat-shown";
import { useSessionComputeLabel } from "@/compute-label";
import { useWorkspaceModelCatalog } from "@/model-catalog";
import { readPendingPrompt, forgetPendingPrompt } from "@/pending-prompt";
import { ComposerPlusMenu } from "@/new-session-options";
import { SubscriptionAccountRow } from "@/subscription-account-row";
import { useSessionFullAccess, type SessionFullAccess } from "@/session-full-access";
import { AppThemeProvider } from "@/theme";
import { useComposerVoice } from "@/voice";
import { openLinkFromApp } from "@/app-link-registry";
import { appSessionPath } from "@/app-links";
import { openOnWeb, webPaths, webUrl } from "@/web-links";
import { ArtifactLinkCard } from "@/artifact-link-card";
import { viewerParamsForLink, viewerPath } from "@/artifacts";
import { voiceCommandForSession } from "@/voice-command-model";
import { useVoiceCommands } from "@/voice-commands";

/** The session menu item that sends outside calls (Siri, Phone, Shortcuts) to this session. */
const CALL_PIN_ACTION = "opengeni.take-calls-here";
/** The session menu item that makes (or edits) this chat's voice command. */
const VOICE_COMMAND_ACTION = "opengeni.voice-command";
/** The session menu item that opens this conversation in the web app. */
const OPEN_ON_WEB_ACTION = "opengeni.open-on-web";
/** The session menu item that copies this conversation's web link. */
const COPY_LINK_ACTION = "opengeni.copy-link";
/** The session menu item that mutes or unmutes this session's replies for the person. */
const MUTE_REPLIES_ACTION = "opengeni.mute-replies";
/** Session menu items for full access: a time limit to give it for, or turning it off. */
const FULL_ACCESS_ACTION = "opengeni.full-access";
const FULL_ACCESS_GRANT_PREFIX = "opengeni.full-access.grant:";
const FULL_ACCESS_REVOKE_ACTION = "opengeni.full-access.revoke";

/** The session menu's full access entry, as the web header's shield and ⋯ menu offer it. */
function fullAccessMenuAction(access: SessionFullAccess | null): MenuAction[] {
  if (!access) return [];
  const durations = ADMIN_ACCESS_DURATIONS.map((each) => ({
    id: `${FULL_ACCESS_GRANT_PREFIX}${each.value}`,
    title: each.label,
  }));
  const { state } = access;
  if (!state.active) {
    return state.canGrant
      ? [
          {
            id: FULL_ACCESS_ACTION,
            title: "Give full access",
            image: "checkmark.shield" as MenuAction["image"],
            subactions: durations,
          },
        ]
      : [];
  }
  const subactions: MenuAction[] = [
    ...(state.canGrant
      ? [{ id: `${FULL_ACCESS_ACTION}.change`, title: "Change time limit", subactions: durations }]
      : []),
    ...(state.canRevoke
      ? [
          {
            id: FULL_ACCESS_REVOKE_ACTION,
            title: "Turn off full access",
            image: "xmark.shield" as MenuAction["image"],
            attributes: { destructive: true },
          },
        ]
      : []),
  ];
  return subactions.length > 0
    ? [
        {
          id: FULL_ACCESS_ACTION,
          title: `Full access · ${endsText(state.expiresAt)}`,
          image: "checkmark.shield.fill" as MenuAction["image"],
          subactions,
        },
      ]
    : [];
}

/** Interactive answers remember picks and what was sent across app launches. */
const answerStore: InteractiveAnswerStore = {
  get: (key) => AsyncStorage.getItem(key),
  set: (key, value) => AsyncStorage.setItem(key, value),
};

export default function SessionScreen() {
  const { id, at, workspace } = useLocalSearchParams<{
    id: string;
    at?: string;
    workspace?: string;
  }>();
  // Opened from the inbox, a notification or a link: land on that moment.
  const focusSequence = at && /^[1-9][0-9]*$/u.test(at) ? Number(at) : undefined;
  const { account, client, models, workspaceId: currentWorkspaceId } = useAccount();
  // A session opened from elsewhere names its own workspace, so the screens
  // underneath keep theirs and Back returns to them unchanged.
  const workspaceId = workspace || currentWorkspaceId;
  if (!workspaceId || !id) {
    return (
      <View style={{ flex: 1, alignItems: "center", justifyContent: "center" }}>
        <Text>No workspace selected</Text>
      </View>
    );
  }
  return (
    <AppThemeProvider>
      <LiveSession
        key={`${account?.id ?? "signed-out"}:${workspaceId}:${id}`}
        client={client}
        models={models}
        baseUrl={account?.baseUrl ?? null}
        sessionId={id}
        subjectId={account?.subjectId ?? null}
        workspaceId={workspaceId}
        focusSequence={focusSequence}
      />
    </AppThemeProvider>
  );
}

/** Where the system sign-in browser hands back to the app (app.json `scheme`). */
const CONNECT_RETURN_PREFIX = "opengeni://open";

/**
 * Where a connect card remembers the attempt it is waiting on, so setup picks
 * up again when the app was closed mid-sign-in. Only the attempt id is kept;
 * the server checks who may recover it.
 */
const connectAttemptHints = {
  read(key: string): string | null {
    try {
      return SecureStore.getItem(attemptHintKey(key));
    } catch {
      return null;
    }
  },
  remember(key: string, attemptId: string): void {
    try {
      SecureStore.setItem(attemptHintKey(key), attemptId);
    } catch {
      /* Recovery hint only. */
    }
  },
  forget(key: string): void {
    void SecureStore.deleteItemAsync(attemptHintKey(key)).catch(() => undefined);
  },
};

/** Secure storage keys allow letters, digits, ".", "-" and "_" only. */
function attemptHintKey(key: string): string {
  return key.replace(/[^A-Za-z0-9._-]/gu, "_");
}

/**
 * Connect requests in this conversation sign in through the system sign-in
 * browser. The provider returns to the deployment's hand-back page, which
 * opens this conversation in the app again.
 */
function inChatConnectOptions(
  baseUrl: string | null,
  workspaceId: string,
  sessionId: string,
): NativeInChatConnectOptions | undefined {
  if (!baseUrl) return undefined;
  const origin = baseUrl.replace(/\/+$/u, "");
  const conversation = `${origin}${webPaths.session(workspaceId, sessionId)}`;
  return {
    browser: {
      openAuthSession: (url) => WebBrowser.openAuthSessionAsync(url, CONNECT_RETURN_PREFIX),
      dismiss: () => WebBrowser.dismissAuthSession(),
    },
    returnUrl: desktopAppReturnUrl(conversation, origin),
    openUrl: (url) => void Linking.openURL(url),
    attemptHints: connectAttemptHints,
    // A computer connects from the computer itself: send this chat there.
    // iOS shares a URL as a link; Android shares text.
    shareConversation: () =>
      void Share.share(
        Platform.OS === "ios" ? { url: conversation } : { message: conversation },
      ).catch(() => {}),
  };
}

function LiveSession(props: {
  focusSequence?: number | undefined;
  client: ReturnType<typeof useAccount>["client"];
  models: ReturnType<typeof useAccount>["models"];
  baseUrl: string | null;
  sessionId: string;
  /** The account the chat is open as; the screen remounts when it changes. */
  subjectId: string | null;
  workspaceId: string;
}) {
  const t = useOpenGeniText();
  const theme = useNativeTimelineTheme();
  const insets = useSafeAreaInsets();
  const inChatConnect = useMemo(
    () => inChatConnectOptions(props.baseUrl, props.workspaceId, props.sessionId),
    [props.baseUrl, props.workspaceId, props.sessionId],
  );
  // Reading the session reads, in the inbox, the replies it has shown: once
  // its history shows, when it comes back into focus, and on leaving.
  const { client: inboxClient, sessionId: readSessionId, subjectId: readSubjectId } = props;
  const [focused, setFocused] = useState(false);
  useFocusEffect(
    useCallback(() => {
      setFocused(true);
      return () => {
        setFocused(false);
        void markSessionInboxRead(inboxClient, readSessionId, readSubjectId);
      };
    }, [inboxClient, readSessionId, readSubjectId]),
  );
  useEffect(() => {
    rememberOpenedSession({ workspaceId: props.workspaceId, sessionId: props.sessionId });
  }, [props.workspaceId, props.sessionId]);
  // How far this chat has been shown: the newest event of a layout the
  // timeline measured with its newest messages in view, while the person
  // could see it. Reply and failure notices, inbox replies and the read
  // marker go only that far; what arrives while the reader looks at older
  // messages, or the phone is locked, stays unread.
  const { shownThrough, onNewestInView } = useChatShown(props.sessionId, focused);
  const native = useChatSession({
    client: props.client,
    sessionId: props.sessionId,
    workspaceId: props.workspaceId,
    readThrough: focused && shownThrough > 0 ? shownThrough : null,
  });
  // Send, Steer and answers to the agent wait for the person's AI provider permission.
  const controller = useAiConsentGatedSession(native);
  const newestEvent = useMemo(
    () =>
      native.events.reduce(
        (newest, event) =>
          event.sessionId === props.sessionId ? Math.max(newest, event.sequence) : newest,
        0,
      ),
    [native.events, props.sessionId],
  );
  const shownKey = useRef({}).current;
  useEffect(() => {
    noteChatShown(
      shownKey,
      props.sessionId,
      props.subjectId,
      shownThrough > 0 ? shownThrough : null,
    );
  }, [props.sessionId, props.subjectId, shownKey, shownThrough]);
  useEffect(
    () => () => noteChatShown(shownKey, props.sessionId, props.subjectId, null),
    [props.sessionId, props.subjectId, shownKey],
  );
  const historyShown = shownThrough > 0;
  useEffect(() => {
    if (focused && historyShown) {
      void markSessionInboxRead(inboxClient, readSessionId, readSubjectId);
    }
  }, [focused, historyShown, inboxClient, readSessionId, readSubjectId]);
  const session = controller.session.session;
  const { account, workspaceId: appWorkspaceId, chatLists } = useAccount();
  // The lists underneath follow this chat's row while it is open, so going back
  // shows them already in order rather than reordering under the next tap.
  useEffect(() => {
    if (session && session.workspaceId === props.workspaceId)
      chatLists.rememberSessionRow(session, { focused });
  }, [session, props.workspaceId, chatLists, focused]);
  const feedback = useMemo(
    () => ({ client: props.client, workspaceId: props.workspaceId, sessionId: props.sessionId }),
    [props.client, props.workspaceId, props.sessionId],
  );
  const webBaseUrl = account?.baseUrl ?? null;
  // Agent images and previews resolve through this workspace; artifacts and Sites open in the app.
  const renderMarkdown = useMemo(() => {
    const openResolvedLink = (target: OpenGeniLinkTarget, title?: string) => {
      // Another chat opens here in the app, in the workspace the link names (or this one).
      if (target.kind === "session") {
        router.push(
          appSessionPath(target.sessionId, target.workspaceId ?? props.workspaceId, null),
        );
        return;
      }
      // A meeting opens on the meeting screen, which shows the app's workspace;
      // a chat from another workspace opens it on the web, in that workspace.
      if (target.kind === "meeting") {
        const workspace = target.workspaceId ?? props.workspaceId;
        const path = openGeniConsolePath(target, workspace);
        if (workspace === appWorkspaceId) router.push(`/meeting/${target.recordingId}`);
        else if (webBaseUrl && path) openOnWeb(webBaseUrl, path);
        return;
      }
      // Artifacts, Sites and files open in the app's viewer, titled by the
      // card's name (a retained file's record has none).
      const viewer = viewerParamsForLink(target, props.workspaceId);
      if (viewer) router.push(viewerPath({ ...viewer, from: props.sessionId, title }));
    };
    const openLink = (target: OpenGeniLinkTarget, title?: string) => {
      void resolveOpenGeniLinkTarget(props.client, target, props.workspaceId, {
        sessionId: props.sessionId,
      })
        .then((resolved) => openResolvedLink(resolved, title))
        .catch((error: unknown) =>
          Alert.alert(
            t("markdown.openArtifact"),
            error instanceof Error ? error.message : String(error),
          ),
        );
    };
    return createWebMarkdownRenderer({
      // Opengeni conversations open in the app; anything else in the browser.
      onLinkPress: (url) => {
        openLinkFromApp(url);
        return false;
      },
      onCopy: (text) => void copyText(text),
      onOpenGeniLink: (target) => openLink(target),
      // An artifact linked on its own line is a card that opens it.
      renderOpenGeniLink: ({ target, children }) =>
        viewerParamsForLink(target, props.workspaceId) ? (
          <ArtifactLinkCard
            client={props.client}
            workspaceId={props.workspaceId}
            target={target}
            onOpen={(title) => openLink(target, title)}
          >
            {children}
          </ArtifactLinkCard>
        ) : undefined,
      ...createNativePreviewRenderers(t, {
        client: props.client,
        workspaceId: props.workspaceId,
        onOpenLink: (target) => openLink(target),
      }),
    });
  }, [props.client, props.workspaceId, props.sessionId, t, appWorkspaceId, webBaseUrl]);
  const catalog = useWorkspaceModelCatalog(props.workspaceId);
  const computeLabel = useSessionComputeLabel(props.workspaceId, props.sessionId);
  const [pickerOpen, setPickerOpen] = useState(false);
  // The composer owns the next turn's policy, exactly as the web picker edits it.
  const composer = controller.composer;
  const voice = useComposerVoice({
    workspaceId: props.workspaceId,
    value: composer.value,
    setValue: composer.setValue,
    scope: props.sessionId,
  });
  // A chat on a model this workspace no longer offers moves its next message
  // to the model a new turn would run on, as on web. A failed chat keeps its
  // model until the person chooses: Retry re-runs it with the composer's.
  useUnavailableModelReplacement({
    composer,
    models: catalog.models,
    rows: catalog.rows,
    defaultSelection: catalog.defaultSelection,
    error: catalog.error,
    enabled: controller.sessionStatus !== "failed",
  });
  const policy = composer.policy ?? null;
  const model = policy?.model ?? session?.model ?? null;
  const effort = policy?.reasoningEffort ?? session?.reasoningEffort ?? null;
  // The web composer's phone-width pill: compact model name, effort when it is a choice.
  const pill = model ? compactModelPill(t, props.models, model, effort ?? undefined) : null;
  // The next turn's subscription, whose account the model sheet can switch, as on web.
  const accountProvider = policy
    ? subscriptionAccountProvider(policy.model, findPickerRow(catalog.rows, policy.model)?.catalog)
    : null;
  const [pendingPrompt] = useState(() =>
    readPendingPrompt(props.client, props.workspaceId, props.sessionId),
  );
  useEffect(() => {
    if (controller.initialHistoryReady)
      forgetPendingPrompt(props.client, props.workspaceId, props.sessionId);
  }, [controller.initialHistoryReady, props.client, props.workspaceId, props.sessionId]);
  const refreshSession = controller.session.refresh;
  const title = session ? sessionDisplayTitle(session) : "";
  // A sub-agent chat says which chat it belongs to and leads back there, as
  // the web header does; it may have been opened straight from search.
  const parent = controller.lineage.lineage?.ancestors.at(-1) ?? null;
  // The agent's (or the chat's own) avatar beside the title, as on the web header.
  const identity = useNativeSessionIdentity(session, props.client);
  const agentCall = useAgentCall();
  const onCall = agentCall.sessionId === props.sessionId;
  // In the call's own conversation the green phone button returns to the call,
  // so the floating on-call pill would only cover the header.
  const { hidePillFor } = agentCall;
  useFocusEffect(
    useCallback(
      () => (onCall ? hidePillFor(props.sessionId) : undefined),
      [hidePillFor, onCall, props.sessionId],
    ),
  );
  const callPreferences = useOutsideCallPreferences();
  const takesCalls =
    callPreferences.target === "pinned" && callPreferences.pinned?.sessionId === props.sessionId;
  const workspaceId = props.workspaceId;
  const voiceCommand = voiceCommandForSession(useVoiceCommands(), workspaceId, props.sessionId);
  // Sub-agent sessions are not conversations to call by name.
  const offersVoiceCommand = session ? session.parentSessionId === null : false;
  const repliesMute = useSessionRepliesMute(
    props.client,
    props.workspaceId,
    props.sessionId,
    session ? session.parentSessionId === null : false,
  );
  const fullAccess = useSessionFullAccess(props.client, props.workspaceId, props.sessionId);
  const fullAccessOn = fullAccess?.state.active === true;
  const onFullAccessAction = useCallback(
    (event: string) => {
      if (!fullAccess) return;
      const done = (ok: boolean, failure: string) => {
        if (ok) void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
        else Alert.alert(failure, "Try again in a moment.");
      };
      if (event === FULL_ACCESS_REVOKE_ACTION) {
        void fullAccess.revoke().then((ok) => done(ok, "Couldn't turn off full access"));
        return;
      }
      const duration = event.slice(FULL_ACCESS_GRANT_PREFIX.length) as AdminAccessDuration;
      const give = () =>
        void fullAccess
          .grant(duration)
          .then((ok) =>
            done(
              ok,
              fullAccess.state.active
                ? "Couldn't change the time limit"
                : "Couldn't give full access",
            ),
          );
      // Changing the time limit needs no second confirmation; turning it on does.
      if (fullAccess.state.active) {
        give();
        return;
      }
      Alert.alert(
        "Give this session your full access?",
        `${ADMIN_ACCESS_GRANT_DESCRIPTION} You can turn it off at any time from this menu.`,
        [
          { text: "Cancel", style: "cancel" },
          { text: "Give full access", onPress: give },
        ],
      );
    },
    [fullAccess],
  );
  const headerTitle = useCallback(
    () => (
      <AppThemeProvider>
        <SessionHeaderTitle
          title={title}
          // No run status in a chat header: the chat list, the conversation
          // and the composer already show whether it's working.
          status={chatHeaderTitleStatus()}
          fullAccess={fullAccessOn}
          avatar={identity.avatar}
          agentName={identity.agentName}
          // One trailing button (the menu) leaves the title the room a back
          // button takes; on a call the green call button joins it.
          // react-native-screens re-lays out the bar when this width changes.
          sideInset={chatHeaderTitleInset(onCall)}
        />
      </AppThemeProvider>
    ),
    [fullAccessOn, identity, onCall, title],
  );
  const chatMenu = useRef<MenuComponentRef>(null);
  const headerRight = useCallback(
    () =>
      session ? (
        <AppThemeProvider>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
            {/* The empty composer's call button starts a call; the header only
                offers the way back while this chat is on one. */}
            {chatHeaderShowsReturnToCall(onCall) ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Return to call"
                hitSlop={8}
                onPress={() => {
                  void Haptics.selectionAsync();
                  agentCall.callSession(props.sessionId, workspaceId);
                }}
                style={({ pressed }) => ({
                  width: 36,
                  height: 36,
                  borderRadius: 18,
                  alignItems: "center",
                  justifyContent: "center",
                  opacity: pressed ? 0.6 : 1,
                  backgroundColor: "#34C759",
                })}
              >
                <Icon name="phone" size={20} color="#FFFFFF" />
              </Pressable>
            ) : null}
            <SessionActionsButton
              session={session}
              client={props.client}
              onChanged={() => void refreshSession()}
              onActionFeedback={() => void Haptics.selectionAsync()}
              renderMenu={({ actions, trigger }) => (
                <NativeMenu
                  ref={chatMenu}
                  actions={[
                    ...chatMenuCallActions(onCall).map((action) => ({
                      ...action,
                      image: action.image as MenuAction["image"],
                    })),
                    ...(webBaseUrl
                      ? [
                          {
                            id: OPEN_ON_WEB_ACTION,
                            title: "Open in web",
                            image: "safari" as MenuAction["image"],
                          },
                          {
                            id: COPY_LINK_ACTION,
                            title: "Copy link",
                            image: "link" as MenuAction["image"],
                          },
                        ]
                      : []),
                    {
                      id: CALL_PIN_ACTION,
                      title: takesCalls ? "Stop taking calls here" : "Take calls here",
                      image: (takesCalls
                        ? "phone.down"
                        : "phone.arrow.down.left") as MenuAction["image"],
                    },
                    ...(offersVoiceCommand
                      ? [
                          {
                            id: VOICE_COMMAND_ACTION,
                            title: voiceCommand
                              ? `Voice command “${voiceCommand.name}”`
                              : "Add voice command",
                            image: "waveform" as MenuAction["image"],
                          },
                        ]
                      : []),
                    ...(repliesMute
                      ? [
                          {
                            id: MUTE_REPLIES_ACTION,
                            title: repliesMute.muted ? "Unmute replies" : "Mute replies",
                            image: (repliesMute.muted
                              ? "bell"
                              : "bell.slash") as MenuAction["image"],
                          },
                        ]
                      : []),
                    ...fullAccessMenuAction(fullAccess),
                    ...actions.map((action) => ({
                      id: action.key,
                      title: action.label,
                      ...(action.systemImage
                        ? { image: action.systemImage as MenuAction["image"] }
                        : {}),
                      ...(action.destructive ? { attributes: { destructive: true } } : {}),
                    })),
                  ]}
                  onPressAction={({ nativeEvent }) => {
                    if (nativeEvent.event === CALL_ACTION) {
                      void Haptics.selectionAsync();
                      agentCall.callSession(props.sessionId, workspaceId);
                      return;
                    }
                    if (nativeEvent.event === OPEN_ON_WEB_ACTION) {
                      if (webBaseUrl)
                        openOnWeb(webBaseUrl, webPaths.session(workspaceId, props.sessionId));
                      return;
                    }
                    if (nativeEvent.event === COPY_LINK_ACTION) {
                      if (!webBaseUrl) return;
                      void copyText(
                        webUrl(webBaseUrl, webPaths.session(workspaceId, props.sessionId)),
                      ).then(() =>
                        Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success),
                      );
                      return;
                    }
                    if (nativeEvent.event === CALL_PIN_ACTION) {
                      void Haptics.selectionAsync();
                      if (takesCalls) unpinCallSession();
                      else if (workspaceId)
                        pinCallSession({ workspaceId, sessionId: props.sessionId, title });
                      return;
                    }
                    if (nativeEvent.event === VOICE_COMMAND_ACTION) {
                      router.push(
                        voiceCommand
                          ? {
                              pathname: "/voice-command",
                              params: { command: voiceCommand.id },
                            }
                          : {
                              pathname: "/voice-command",
                              params: {
                                workspace: workspaceId,
                                session: props.sessionId,
                                title,
                                ...(identity.agentName ? { agent: identity.agentName } : {}),
                              },
                            },
                      );
                      return;
                    }
                    if (nativeEvent.event === MUTE_REPLIES_ACTION) {
                      void Haptics.selectionAsync();
                      void repliesMute?.toggle().then((muted) => {
                        if (muted === null) {
                          void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
                        }
                      });
                      return;
                    }
                    if (
                      nativeEvent.event === FULL_ACCESS_REVOKE_ACTION ||
                      nativeEvent.event.startsWith(FULL_ACCESS_GRANT_PREFIX)
                    ) {
                      void Haptics.selectionAsync();
                      onFullAccessAction(nativeEvent.event);
                      return;
                    }
                    actions.find((action) => action.key === nativeEvent.event)?.onPress();
                  }}
                >
                  {Platform.OS === "android" && isValidElement(trigger) ? (
                    // Android's menu trigger takes touches but not keyboard focus, so
                    // the button that takes focus also opens the menu.
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={t("native.timeline.messages.chatActions")}
                      onPress={() => chatMenu.current?.show()}
                    >
                      {cloneElement(trigger as ReactElement<{ accessible?: boolean }>, {
                        accessible: false,
                      })}
                    </Pressable>
                  ) : (
                    trigger
                  )}
                </NativeMenu>
              )}
            />
          </View>
        </AppThemeProvider>
      ) : null,
    [
      agentCall,
      fullAccess,
      identity.agentName,
      onCall,
      onFullAccessAction,
      offersVoiceCommand,
      props.client,
      props.sessionId,
      refreshSession,
      repliesMute,
      session,
      t,
      takesCalls,
      title,
      voiceCommand,
      webBaseUrl,
      workspaceId,
    ],
  );
  // Camera, photos and files, as the web composer's + offers them.
  const takePhoto = controller.attachments.takePhoto;
  const attachMenu = (
    <ComposerPlusMenu
      onTakePhoto={takePhoto ? () => void takePhoto() : undefined}
      onPickImages={() => void controller.attachments.pickImages()}
      onPickFiles={() => void controller.attachments.pickDocuments()}
    />
  );
  return (
    <>
      <Stack.Screen
        options={{
          title,
          headerTitle,
          headerRight,
          headerStyle: { backgroundColor: theme.colors.bg },
          headerTintColor: theme.colors.fg,
          headerShadowVisible: false,
        }}
      />
      <NativeSessionScreen
        controller={controller}
        followOwnSend={false}
        pendingPrompt={pendingPrompt}
        focusSequence={props.focusSequence}
        throughSequence={newestEvent}
        onNewestInView={onNewestInView}
        client={props.client}
        models={props.models}
        renderMarkdown={renderMarkdown}
        answerStore={answerStore}
        onCopy={(text) => void copyText(text)}
        onOpenSession={(sessionId) => router.push(`/session/${sessionId}`)}
        topBar={
          parent ? (
            <ParentChatLink
              title={sessionDisplayTitle(parent)}
              onPress={() => router.push(appSessionPath(parent.id, workspaceId, null))}
            />
          ) : undefined
        }
        bottomInset={insets.bottom}
        inChatConnect={inChatConnect}
        computeLabel={computeLabel}
        feedback={feedback}
        composer={{
          onActionFeedback: () => void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light),
          voice,
          // An empty composer calls this session, as its header button does.
          call: {
            active: onCall,
            // Prepares this chat's call while the composer shows it.
            sessionId: props.sessionId,
            workspaceId,
            // While the call is on, its button replaces Stop in this chat.
            live: onCall && agentCall.live === true,
            onPress: () => {
              void Haptics.selectionAsync();
              agentCall.callSession(props.sessionId, workspaceId);
            },
          },
          renderLeading: () => attachMenu,
          options: pill ? (
            <ComposerPill
              label={pill.name}
              detail={pill.effort}
              fast={(policy?.latencyMode ?? session?.latencyMode) === "fast"}
              ultrafast={(policy?.latencyMode ?? session?.latencyMode) === "ultrafast"}
              leading={<ModelMark model={model ?? ""} size={14} color={theme.colors.fg} />}
              onPress={
                policy
                  ? () => {
                      catalog.refresh();
                      setPickerOpen(true);
                    }
                  : undefined
              }
            />
          ) : null,
          // The chat's model arrives with the chat: its pill's room is kept
          // from the first paint, so a waiting approval doesn't move.
          optionsPending: !pill,
        }}
      />
      {policy ? (
        <ModelPickerSheet
          open={pickerOpen}
          onClose={() => setPickerOpen(false)}
          rows={catalog.rows}
          loading={catalog.loading && catalog.rows.length === 0}
          error={catalog.error}
          model={policy.model}
          keepVisible={session?.model ? [session.model] : undefined}
          effort={policy.reasoningEffort}
          latencyMode={policy.latencyMode}
          hasImageAttachments={controller.attachments.attachments.some(
            (file) => file.status !== "failed" && file.contentType.startsWith("image/"),
          )}
          groupPresentation={{
            opengeni_credits: {
              label: "Opengeni",
              icon: <BrandMark width={15} color={theme.colors["fg-subtle"]} />,
            },
          }}
          onModelChange={composer.setModel}
          onEffortChange={composer.setReasoningEffort}
          onLatencyModeChange={composer.setLatencyMode}
          onSelectionFeedback={() => void Haptics.selectionAsync()}
          footer={
            accountProvider ? (
              <SubscriptionAccountRow
                client={props.client}
                workspaceId={props.workspaceId}
                sessionId={props.sessionId}
                provider={accountProvider}
                events={controller.events}
              />
            ) : null
          }
        />
      ) : null}
    </>
  );
}

/** The chat a sub-agent chat belongs to, above its timeline: a tap opens it. */
function ParentChatLink(props: { title: string; onPress: () => void }) {
  const theme = useNativeTimelineTheme();
  const c = theme.colors;
  return (
    <Pressable
      accessibilityRole="link"
      accessibilityLabel={`Back to ${props.title}`}
      onPress={props.onPress}
      hitSlop={{ top: 6, bottom: 6 }}
      style={({ pressed }) => ({
        flexDirection: "row",
        alignItems: "center",
        alignSelf: "flex-start",
        gap: 4,
        maxWidth: "100%",
        marginHorizontal: 12,
        marginTop: 4,
        marginBottom: 2,
        paddingHorizontal: 6,
        paddingVertical: 4,
        borderRadius: theme.radius.sm,
        backgroundColor: pressed ? c.hover : "transparent",
      })}
    >
      <Icon scaleWithText name="chevron-left" size={12} color={c["fg-muted"]} />
      <Text
        numberOfLines={1}
        style={{
          ...fontStyle(theme),
          flexShrink: 1,
          fontSize: 12,
          lineHeight: 16,
          color: c["fg-muted"],
        }}
      >
        {props.title}
      </Text>
    </Pressable>
  );
}
