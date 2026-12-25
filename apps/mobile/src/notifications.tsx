import type {
  InboxEntry,
  InboxSettings,
  NativePushDevice,
  NativePushRule,
  OpenGeniClient,
} from "@opengeni/sdk";
import { toolReviewDraftEdits } from "@opengeni/react/approval-review-model";
import type { ChatClient } from "@opengeni/sdk";
import { inboxAttention, inboxBadgeCount } from "@opengeni/sdk";
import { approvableUnseen } from "@opengeni/sdk/tool-review-reach";
import * as Application from "expo-application";
import Constants from "expo-constants";
import * as Notifications from "expo-notifications";
import { router, usePathname } from "expo-router";
import { useCallback, useEffect, useRef, useState } from "react";
import { AppState, Linking, Platform } from "react-native";
import { useAccount } from "@/account";
import { appSessionPath } from "@/app-links";
import {
  closedNotifications,
  deliveredAtMs,
  deliveryGate,
  notificationTapKey,
} from "@/inbox-badge";
import type { SettingsSection } from "@/settings-model";
import {
  useFullScreenRings,
  useNativeVoipToken,
  type FullScreenRings,
} from "@opengeni/react-native";
import { sharedCallAdapter } from "@/call";
import { dismissToHome } from "@/navigation";
import {
  afterTapAction,
  beginTap,
  noteRequestedLink,
  notificationAccount,
  readsLaunchTap,
  settleSwitchedTap,
} from "@/sign-in-return";
import {
  apnsEnvironment,
  pushRegistrationProblem,
  refreshPushRegistration,
  type CurrentPushDevice,
} from "@/push-registration";

/** The rules a person can turn on, in the order Settings shows them. */
export const NOTIFICATION_RULES: Array<{ rule: NativePushRule; title: string; subtitle: string }> =
  [
    {
      rule: "needs_input",
      title: "Needs you",
      subtitle: "The agent asks a question or needs an approval",
    },
    { rule: "reply_ready", title: "Replies", subtitle: "The agent finished a reply" },
    { rule: "failed", title: "Failures", subtitle: "A turn failed" },
    { rule: "agent", title: "From the agent", subtitle: "The agent chose to notify you" },
  ];

/**
 * What "Turn on notifications" turns on. A phone that already saved its rules
 * keeps them; Settings changes each one.
 */
export const DEFAULT_RULES: readonly NativePushRule[] = [
  "needs_input",
  "reply_ready",
  "failed",
  "agent",
];

/** Agents ringing this phone: off until the person turns it on here. */
const CALL_RULES: readonly NativePushRule[] = ["call", "call_members"];
const isCallRule = (rule: NativePushRule) => CALL_RULES.includes(rule);

/**
 * Whether this build can ring for agent calls: PushKit and CallKit on iPhone,
 * a call push and a system call on Android.
 */
function agentCallsSupported(): boolean {
  return Boolean(sharedCallAdapter()?.incoming);
}

/** The data every Opengeni push carries, so a tap can open the right place. */
export interface PushData {
  sessionId?: string;
  workspaceId?: string;
  subjectId?: string;
  rule?: NativePushRule;
  eventType?: string;
  /** The session event the push is about; opening lands on it. */
  sequence?: number;
  /** A schedule's note: the thread whose open note the alert stands for. */
  thread?: string;
  /** Where the alert stands among its thread's alerts: a later one is newer. */
  threadOrder?: number;
  /**
   * A notice about something other than a chat (such as a subscription
   * account that needs signing in again): the web address a tap opens.
   */
  url?: string;
  /** The decision card the push is about; a tap opens it in the stack. */
  cardId?: string;
  /** This phone's own notice that a message written offline was not sent. */
  unsent?: boolean;
}

function sessionPath(data: PushData): string {
  if (data.cardId) return `/inbox?card=${encodeURIComponent(data.cardId)}`;
  // The push names its session's workspace, so the screen does not depend on
  // the workspace switch below having landed first.
  if (data.sessionId && data.workspaceId)
    return appSessionPath(data.sessionId, data.workspaceId, data.sequence ?? null);
  return data.sequence
    ? `/session/${data.sessionId}?at=${data.sequence}`
    : `/session/${data.sessionId}`;
}

/** Go to what a tapped notification is about. */
function openTapped(data: PushData): void {
  // A place of the bar sits on Home, never on top of another screen.
  if (data.cardId) dismissToHome();
  router.push(sessionPath(data));
}

/**
 * Notices that are about a chat's latest answer (a reply, a failed run, a
 * message this phone could not send): the chat on screen reads them, so they
 * leave Notification Center then. A reply or failure counts only once the
 * chat has shown its event (`shownThrough`, the newest sequence it shows; null
 * while its history has not loaded); a message not sent shows from the
 * device at once. A notice for another account signed in on this phone is
 * not about the chat on screen, even when both can open that chat.
 */
function readOnScreen(
  data: PushData | undefined,
  sessionId: string,
  shownThrough: number | null,
  subjectId: string | null,
): boolean {
  if (!aboutChatOnScreen(data, sessionId, subjectId)) return false;
  if (data!.unsent === true) return true;
  if (data!.rule !== "reply_ready" && data!.rule !== "failed") return false;
  return shownThrough !== null && (data!.sequence === undefined || data!.sequence <= shownThrough);
}

/** The notice is about `sessionId` as the account on screen (`subjectId`) sees it. */
function aboutChatOnScreen(
  data: PushData | undefined,
  sessionId: string | null,
  subjectId: string | null,
): boolean {
  if (sessionId === null || data === undefined || data.sessionId !== sessionId) return false;
  return data.subjectId === undefined || data.subjectId === subjectId;
}

/**
 * Dismiss the notices `sessionId`, open as `subjectId`, already shows. Both
 * are taken when the chat shows them: if another account comes on screen
 * meanwhile, what this one has read says nothing about its notices.
 */
async function dismissChatNotifications(
  sessionId: string,
  shownThrough: number | null,
  subjectId: string | null,
): Promise<void> {
  const presented = await Notifications.getPresentedNotificationsAsync().catch(() => []);
  for (const notification of presented) {
    if (visibleSubjectId !== subjectId) return;
    const data = notification.request.content.data as PushData | undefined;
    if (!readOnScreen(data, sessionId, shownThrough, subjectId)) {
      continue;
    }
    await Notifications.dismissNotificationAsync(notification.request.identifier).catch(
      () => undefined,
    );
  }
}

/**
 * Tell the person that a message written without a connection was refused
 * when this phone sent it later, with its chat closed: the messages behind it
 * wait until it is retried or removed there. Only when notifications are on.
 */
export async function notifyUnsentMessage(target: {
  workspaceId: string;
  sessionId: string;
  subjectId: string;
  /** The chat's title, so the person knows which chat it is. */
  chatTitle?: string | null | undefined;
}): Promise<void> {
  const permission = await Notifications.getPermissionsAsync().catch(() => null);
  if (!permission?.granted) return;
  const data: PushData = {
    sessionId: target.sessionId,
    workspaceId: target.workspaceId,
    subjectId: target.subjectId,
    unsent: true,
  };
  await Notifications.scheduleNotificationAsync({
    content: {
      // Titled like a reply push: the chat, then what happened in it.
      title: target.chatTitle?.trim() || "Message not sent",
      body: target.chatTitle?.trim() ? "Message not sent" : "",
      data: { ...data },
    },
    trigger: null,
  }).catch(() => undefined);
}

/*
 * Actions on the notification itself. Approve asks for the device to be
 * unlocked first; Deny and an inline answer don't open the app. Categories
 * are static, so a question's own options open the app instead of showing as
 * buttons.
 */
const APPROVE_ACTION = "og.approve";
const DENY_ACTION = "og.deny";
const REPLY_ACTION = "og.reply";
void Notifications.setNotificationCategoryAsync("og.approval", [
  {
    identifier: APPROVE_ACTION,
    buttonTitle: "Approve",
    options: { opensAppToForeground: false, isAuthenticationRequired: true },
  },
  {
    identifier: DENY_ACTION,
    buttonTitle: "Deny",
    options: { opensAppToForeground: false, isDestructive: true },
  },
]).catch(() => undefined);
void Notifications.setNotificationCategoryAsync("og.question", [
  {
    identifier: REPLY_ACTION,
    buttonTitle: "Answer",
    textInput: { submitButtonTitle: "Send", placeholder: "Your answer" },
    options: { opensAppToForeground: false, isAuthenticationRequired: true },
  },
]).catch(() => undefined);

/**
 * Act on a notification's button without opening the app: decide the one open
 * approval in that session, or answer its one open question. Returns false when
 * the app has to open (several open, a question that needs the full form, or
 * an approval that reaches people).
 */
export async function actOnNotification(
  client: ChatClient<OpenGeniClient>,
  data: PushData,
  action: string,
  text: string | undefined,
  /** What the person changed on that email's card here and hasn't sent. */
  unsentEdits: typeof toolReviewDraftEdits = toolReviewDraftEdits,
): Promise<boolean> {
  if (!data.sessionId) return false;
  const inbox = await client.listInbox();
  const kind = action === REPLY_ACTION ? "question" : "approval";
  const open = inbox.items.filter(
    (item) => item.sessionId === data.sessionId && item.kind === kind,
  );
  const item = open[0];
  if (open.length !== 1 || !item) return false;
  if (kind === "approval") {
    // An MCP server's question is answered in the app, where it is shown; an
    // older lock-screen action must not answer a question asked since.
    if (item.serverQuestion) return false;
    // An email changed here and not sent yet: its card shows that version, and
    // this button must not send the agent's over it.
    if (action === APPROVE_ACTION) {
      const version = unsentEdits(item.sourceKey);
      if (!version.ok || version.edits) return false;
    }
    // The notification says neither who the action reaches nor that its account
    // still lacks access, so such an approval opens the chat, which does.
    if (action === APPROVE_ACTION) {
      const approvable = await client
        .getToolActionReview(item.workspaceId, item.sessionId, item.sourceKey)
        .then(approvableUnseen, () => false);
      if (!approvable) return false;
    }
    await client.sendApprovalDecision(item.workspaceId, item.sessionId, {
      approvalId: item.sourceKey,
      decision: action === APPROVE_ACTION ? "approve" : "reject",
    });
    return true;
  }
  const answer = text?.trim();
  if (!answer) return false;
  const request = await client.getHumanInputRequest(
    item.workspaceId,
    item.sessionId,
    item.sourceKey,
  );
  const question = request.questions[0];
  if (request.status !== "pending" || request.questions.length !== 1 || !question) return false;
  // A secret is never typed into a notification: the inline reply is plain
  // text, so the reply is dropped and the session opens on the secure card.
  if (question.kind === "secret") return false;
  if (question.kind === "text") {
    await client.submitHumanInputResponse(item.workspaceId, item.sessionId, item.sourceKey, {
      outcome: "answered",
      answers: [{ questionId: question.id, values: [answer] }],
    });
    return true;
  }
  // A choice question takes a typed answer only where it allows its own words.
  if (!question.allowOther) return false;
  await client.submitHumanInputResponse(item.workspaceId, item.sessionId, item.sourceKey, {
    outcome: "answered",
    answers: [{ questionId: question.id, values: [], other: answer }],
  });
  return true;
}

/**
 * The decision cards that wait on the person, as last read, and the inbox's own
 * questions and approvals that are among them; null when unknown.
 */
let decisionCards: {
  count: number;
  waiting: ReadonlySet<string>;
  requests: ReadonlySet<string>;
} | null = null;

/** Tell the badge and Notification Center which decision cards wait on the person. */
export function noteDecisionCards(cards: typeof decisionCards): void {
  decisionCards = cards;
}

/** Keeps the app's dismissals from taking a newer alert under the same identifier. */
const deliveries = deliveryGate();

/**
 * Keep the phone in step with the inbox: the app badge counts what waits on
 * the person, and delivered notifications whose item was answered, decided or
 * withdrawn (here or anywhere else) leave Notification Center.
 */
export async function syncInboxBadge(
  inbox: {
    items: readonly InboxEntry[];
    notices?: readonly InboxEntry[] | undefined;
    /** When the read was sent (device clock); without it nothing is cleared. */
    readStartedAt?: number | undefined;
  },
  activeSubjectId: string | null = null,
): Promise<void> {
  // What waits on the person, counted as the web rail and the desktop Dock
  // count, notices included: unread updates never add to the icon's number.
  // Billing notices, which the app does not show, are left out, and what is a
  // card counts once, as a card.
  const requests = decisionCards?.requests;
  const listed = [...inbox.items, ...(inbox.notices ?? [])];
  const count =
    inboxBadgeCount(
      inboxAttention(requests ? listed.filter((item) => !requests.has(item.id)) : listed),
    ) + (decisionCards?.count ?? 0);
  await Notifications.setBadgeCountAsync(count).catch(() => undefined);
  const readStartedAt = inbox.readStartedAt;
  if (readStartedAt === undefined) return;
  const delivered = async () =>
    (await Notifications.getPresentedNotificationsAsync().catch(() => [])).map((notification) => ({
      identifier: notification.request.identifier,
      date: deliveredAtMs(notification.date),
      data: notification.request.content.data as PushData | undefined,
    }));
  const presented = await delivered();
  const closed = closedNotifications(
    presented,
    inbox.items,
    activeSubjectId,
    readStartedAt,
    decisionCards?.waiting ?? null,
  ).filter(
    (identifier) =>
      !keptForChatOnScreen(
        presented.find((each) => each.identifier === identifier)?.data,
        visibleSessionId,
        visibleSubjectId,
      ),
  );
  if (closed.length === 0) return;
  for (const identifier of closed) {
    // A newer alert can have replaced it under the same identifier (a
    // schedule's iOS collapse id) meanwhile: checked right before each, and
    // one arriving during the dismissal waits for it in the handler, so a
    // newer one stays.
    await deliveries.dismiss(
      identifier,
      readStartedAt,
      async () => {
        const date = (await delivered()).find((each) => each.identifier === identifier)?.date;
        return date !== undefined && date < readStartedAt;
      },
      (closedIdentifier) =>
        Notifications.dismissNotificationAsync(closedIdentifier).catch(() => undefined),
    );
  }
}

function appId(): string {
  return (
    (Platform.OS === "ios"
      ? Constants.expoConfig?.ios?.bundleIdentifier
      : Constants.expoConfig?.android?.package) ?? "ai.opengeni.app"
  );
}

async function devicePushToken(): Promise<string> {
  const token = await Notifications.getDevicePushTokenAsync();
  return typeof token.data === "string" ? token.data : JSON.stringify(token.data);
}

/** The APNs environment of this build's tokens; FCM ignores it. */
function pushEnvironment(): Promise<"development" | "production"> {
  return Platform.OS === "ios"
    ? apnsEnvironment(Application.getIosPushNotificationServiceEnvironmentAsync, __DEV__)
    : Promise.resolve(__DEV__ ? "development" : "production");
}

function currentPushDevice(voipToken: string | null): CurrentPushDevice {
  return {
    platform: Platform.OS === "android" ? "android" : "ios",
    appId: appId(),
    voipToken,
    token: () => devicePushToken().catch(() => null),
    environment: pushEnvironment,
    granted: async () => (await Notifications.getPermissionsAsync()).status === "granted",
    isCallRule,
  };
}

/**
 * The Notifications section of Settings for the active account: whether this
 * device gets pushes for it, and for which events; and whether agents may call
 * this phone. Each signed-in account registers this device with its own
 * credential, so every account's pushes arrive and sign-out stops them.
 */
export function useNotificationSettingsSections(inbox: InboxSettingsState): {
  notifications: SettingsSection | null;
  agentCalls: SettingsSection | null;
} {
  const { account, client, status } = useAccount();
  const voipToken = useNativeVoipToken(sharedCallAdapter());
  const fullScreenRings = useFullScreenRings(sharedCallAdapter());
  const [device, setDevice] = useState<NativePushDevice | null | undefined>(undefined);
  const [permission, setPermission] = useState<Notifications.PermissionStatus | null>(null);
  // Android 13+ reports "denied" before the first prompt; only a refusal the
  // system won't ask again for sends the person to system settings.
  const [canAskAgain, setCanAskAgain] = useState(true);
  // Why the last change couldn't be saved, shown under the section it came from.
  const [problem, setProblem] = useState<{ text: string; calls: boolean } | null>(null);

  useEffect(() => {
    if (status !== "ready") return;
    let live = true;
    void Notifications.getPermissionsAsync().then((result) => {
      if (!live) return;
      setPermission(result.status);
      setCanAskAgain(result.canAskAgain);
    });
    client
      .getNativePushDevice()
      .then((next) => {
        if (live) setDevice(next);
      })
      .catch(() => {
        if (live) setDevice(null);
      });
    return () => {
      live = false;
    };
  }, [client, status, account?.id]);

  const save = useCallback(
    async (rules: NativePushRule[]) => {
      setProblem(null);
      try {
        if (rules.length === 0) {
          await client.unregisterNativePushDevice();
          setDevice(null);
          return;
        }
        // Calls ring an iPhone through PushKit, which needs no notification
        // permission; everything else does, Android's ring screen too.
        let granted =
          permission === "granted" || (Platform.OS === "ios" && rules.every(isCallRule));
        if (!granted) {
          const asked = await Notifications.requestPermissionsAsync();
          setPermission(asked.status);
          setCanAskAgain(asked.canAskAgain);
          granted = asked.status === "granted";
        }
        if (!granted) return;
        const token = await devicePushToken();
        setDevice(
          await client.registerNativePushDevice({
            platform: Platform.OS === "android" ? "android" : "ios",
            appId: appId(),
            environment: await pushEnvironment(),
            token,
            rules,
            voipToken: Platform.OS === "ios" ? voipToken : null,
          }),
        );
      } catch (caught) {
        // A change that only touched calls reports under Calls from agents.
        const before = device?.rules ?? [];
        const changed = [
          ...rules.filter((rule) => !before.includes(rule)),
          ...before.filter((rule) => !rules.includes(rule)),
        ];
        setProblem({
          text: pushRegistrationProblem(caught),
          calls: changed.length > 0 && changed.every(isCallRule),
        });
      }
    },
    [client, device, permission, voipToken],
  );

  if (status !== "ready" || device === undefined) return { notifications: null, agentCalls: null };
  const rules = device?.rules ?? [];
  const agentCalls = agentCallSection({
    rules,
    voipToken,
    problem: problem?.calls ? problem.text : null,
    fullScreenRings,
    save: (next) => void save(next),
  });
  if (permission === "denied" && !canAskAgain) {
    return {
      agentCalls,
      notifications: {
        id: "notifications",
        title: "Notifications",
        footer: "Notifications are off for Opengeni in system settings.",
        rows: [
          {
            kind: "action",
            id: "open-settings",
            title: "Turn on in system settings",
            symbol: "bell.badge",
            onPress: () => void Linking.openSettings(),
          },
        ],
      },
    };
  }
  const notificationRules = rules.filter((rule) => !isCallRule(rule));
  const callRules = rules.filter(isCallRule);
  return {
    agentCalls,
    notifications: {
      id: "notifications",
      title: "Notifications",
      footer:
        (problem && !problem.calls ? problem.text : null) ??
        inbox.problem ??
        (notificationRules.length > 0
          ? "Sent to this device for sessions you start. Tap one to open the session."
          : "Get a push when a session you started needs you."),
      rows:
        notificationRules.length > 0
          ? NOTIFICATION_RULES.flatMap(({ rule, title, subtitle }) => [
              {
                kind: "toggle" as const,
                id: rule,
                title,
                subtitle,
                value: rules.includes(rule),
                onChange: (on: boolean) =>
                  void save(on ? [...rules, rule] : rules.filter((each) => each !== rule)),
              },
              // Right under "Needs you": let questions and approvals break through
              // Focus. A person-wide server setting; only iPhone has Focus levels,
              // and a server that doesn't keep it leaves it out.
              ...(rule === "needs_input" &&
              rules.includes("needs_input") &&
              Platform.OS === "ios" &&
              typeof inbox.settings?.timeSensitiveNeedsYou === "boolean"
                ? [
                    {
                      kind: "toggle" as const,
                      id: "time-sensitive-needs-you",
                      title: "Time-sensitive",
                      subtitle: "Questions and approvals break through Focus",
                      value: inbox.settings.timeSensitiveNeedsYou,
                      onChange: (on: boolean) => void inbox.change({ timeSensitiveNeedsYou: on }),
                    },
                  ]
                : []),
            ])
          : [
              {
                kind: "action" as const,
                id: "enable",
                title: "Turn on notifications",
                symbol: "bell" as const,
                onPress: () => void save([...DEFAULT_RULES, ...callRules]),
              },
            ],
    },
  };
}

/**
 * Calls from agents: whether agents may ring this phone with the system's
 * incoming-call screen. Off unless the person turns it on, per phone. On
 * Android 14 and later the ring shows full screen only once the person allows
 * it in system settings: turning calls on asks for that, and while it is
 * missing the section says so and links to the setting.
 */
function agentCallSection(input: {
  rules: NativePushRule[];
  voipToken: string | null;
  problem: string | null;
  fullScreenRings: FullScreenRings;
  save: (rules: NativePushRule[]) => void;
}): SettingsSection | null {
  if (!agentCallsSupported()) return null;
  const { rules, voipToken, problem, save, fullScreenRings } = input;
  const own = rules.includes("call");
  const members = rules.includes("call_members");
  const without = rules.filter((rule) => !isCallRule(rule));
  // Android rings through the ordinary push token.
  const notReady = Platform.OS === "ios" && !voipToken;
  const phone = Platform.OS === "ios" ? "iPhone" : "phone";
  const notFullScreen = own && !fullScreenRings.allowed;
  return {
    id: "agent-calls",
    title: "Calls from agents",
    footer:
      problem ??
      (notReady
        ? "This iPhone isn't ready to take calls yet. Open the app again in a moment."
        : notFullScreen
          ? fullScreenRings.messages.message
          : own
            ? "Agents call only when something can't wait: it rings like a phone call, follows Focus, and answering opens a voice call in that chat. If you miss it, you get a notification."
            : "Let an agent phone you when something can't wait, such as an outage or a decision blocking urgent work. Off until you turn it on."),
    rows: [
      {
        kind: "toggle",
        id: "agent-calls-own",
        title: `Let agents call this ${phone}`,
        subtitle: "Agents working for you",
        value: own,
        disabled: notReady && !own,
        onChange: (on: boolean) => {
          save(on ? [...without, "call"] : without);
          if (on) fullScreenRings.ask();
        },
      },
      ...(notFullScreen
        ? [
            {
              kind: "action" as const,
              id: "agent-calls-full-screen",
              title: fullScreenRings.messages.title,
              subtitle: "Opens system settings",
              symbol: "gear" as const,
              onPress: () => void fullScreenRings.openSettings(),
            },
          ]
        : []),
      ...(own
        ? [
            {
              kind: "toggle" as const,
              id: "agent-calls-members",
              title: "Teammates' agents too",
              subtitle: "Agents working for others in your workspaces",
              value: members,
              onChange: (on: boolean) =>
                save(on ? [...without, "call", "call_members"] : [...without, "call"]),
            },
          ]
        : []),
    ],
  };
}

/** The session the person is looking at, so its own pushes stay quiet. */
let visibleSessionId: string | null = null;
/** The account it is open as: another account's pushes are not about it. */
let visibleSubjectId: string | null = null;
/**
 * How far each mounted chat screen shows its history (its newest event).
 * Chat screens stack (a sub-agent opened from its parent), so each keeps
 * its own entry, under the account it is open as: what one account's screen
 * shows says nothing about another account's notices for the same chat.
 */
const shownChats = new Map<
  object,
  { sessionId: string; subjectId: string | null; sequence: number }
>();

/** The newest event any mounted screen of the chat, as `subjectId`, shows; null if none. */
export function shownThroughFor(sessionId: string | null, subjectId: string | null): number | null {
  let newest: number | null = null;
  for (const shown of shownChats.values()) {
    if (shown.sessionId === sessionId && shown.subjectId === subjectId) {
      newest = Math.max(newest ?? 0, shown.sequence);
    }
  }
  return newest;
}

/**
 * Opening a chat marks its reply read in the inbox before the chat shows it
 * (it may still be loading, or the reader may be looking at older messages).
 * For the chat on screen, its reply notices go only once it shows them.
 */
export function keptForChatOnScreen(
  data: PushData | undefined,
  onScreenSessionId: string | null,
  onScreenSubjectId: string | null = null,
): boolean {
  return (
    data?.rule === "reply_ready" &&
    onScreenSessionId !== null &&
    aboutChatOnScreen(data, onScreenSessionId, onScreenSubjectId) &&
    !readOnScreen(
      data,
      onScreenSessionId,
      shownThroughFor(onScreenSessionId, onScreenSubjectId),
      onScreenSubjectId,
    )
  );
}

/**
 * A chat screen (`screen`, one key per mounted screen), open as `subjectId`,
 * reports the newest event it shows, and null when it closes, so its reply
 * and failure notices are read only once their answer is on screen, not
 * while it is still loading or failed to load.
 */
export function noteChatShown(
  screen: object,
  sessionId: string,
  subjectId: string | null,
  sequence: number | null,
): void {
  if (sequence === null) {
    shownChats.delete(screen);
    return;
  }
  shownChats.set(screen, { sessionId, subjectId, sequence });
  if (visibleSessionId === sessionId && visibleSubjectId === subjectId) {
    void dismissChatNotifications(sessionId, shownThroughFor(sessionId, subjectId), subjectId);
  }
}

/** The chat on screen (null when none) and the account it is open as. */
export function noteChatOnScreen(sessionId: string | null, subjectId: string | null): void {
  visibleSessionId = sessionId;
  visibleSubjectId = subjectId;
}

/**
 * How a push shows while the app runs. One for the chat on screen is quiet;
 * it leaves the notification list only when the chat on screen, with the app
 * in front, already shows what it is about (a reply or failure the chat has
 * loaded, or a message not sent). A question or an agent asking for the
 * person stays listed until it is answered.
 */
export function pushPresentation(
  data: PushData | undefined,
  onScreenSessionId: string | null,
  appActive: boolean,
  shownThrough: number | null,
  onScreenSubjectId: string | null = null,
): {
  shouldShowBanner: boolean;
  shouldShowList: boolean;
  shouldPlaySound: boolean;
  shouldSetBadge: boolean;
} {
  const quiet = aboutChatOnScreen(data, onScreenSessionId, onScreenSubjectId);
  const read =
    quiet &&
    appActive &&
    onScreenSessionId !== null &&
    readOnScreen(data, onScreenSessionId, shownThrough, onScreenSubjectId);
  return {
    shouldShowBanner: !quiet,
    shouldShowList: !read,
    shouldPlaySound: !quiet,
    shouldSetBadge: false,
  };
}

// Tapped notifications are handled once for the app's life. Switching account
// remounts everything under the account's environment, this router included,
// so this memory lives outside it: otherwise each remount replays the last
// tapped notification, opening an unrelated session and switching back to the
// account that notification belonged to.
const handledResponses = new Set<string>();
let launchResponseHandled = false;
/** A tapped notification waiting for its account to finish switching in. */
let pendingOpen: {
  accountId: string;
  data: PushData;
  at: number;
  isLatest: () => boolean;
} | null = null;
/**
 * Taps that arrived before the saved accounts loaded, routed once they have
 * (kept here: the routing remounts whenever the account changes).
 */
let heldResponses: { response: Notifications.NotificationResponse; isLatest: () => boolean }[] = [];

Notifications.setNotificationHandler({
  handleNotification: async (notification) => {
    const data = notification.request.content.data as PushData | undefined;
    // A data message with nothing to show, such as the end of a call's ring
    // on a phone that cannot ring, stays silent.
    if (!notification.request.content.title && !notification.request.content.body) {
      return {
        shouldShowBanner: false,
        shouldShowList: false,
        shouldPlaySound: false,
        shouldSetBadge: false,
      };
    }
    // Shown only after a dismissal under its identifier is done.
    await deliveries.received(notification.request.identifier);
    return pushPresentation(
      data,
      visibleSessionId,
      AppState.currentState === "active",
      shownThroughFor(visibleSessionId, visibleSubjectId),
      visibleSubjectId,
    );
  },
});

/**
 * Open the session a tapped notification is about, in the account it belongs
 * to: switch account and workspace first when needed. Also refreshes this
 * device's token for the active account when notifications are on.
 */
export function NotificationRouting() {
  const {
    accounts,
    account,
    status,
    switchAccount,
    chooseAccount,
    setWorkspaceId,
    client,
    otherAccountClients,
  } = useAccount();
  const pathname = usePathname();
  const openSessionId = pathname.startsWith("/session/")
    ? pathname.slice("/session/".length)
    : null;
  const openSubjectId = account?.subjectId ?? null;
  noteChatOnScreen(openSessionId, openSubjectId);
  // Opening a chat reads its notices about what it already shows; the rest
  // go once it shows them (`noteChatShown`). Again when another account
  // opens it.
  useEffect(() => {
    if (openSessionId) {
      void dismissChatNotifications(
        openSessionId,
        shownThroughFor(openSessionId, openSubjectId),
        openSubjectId,
      );
    }
  }, [openSessionId, openSubjectId]);

  const open = useCallback(
    (data: PushData, isLatest: () => boolean) => {
      // A newer tap came while this one's action ran: it has the say.
      if (!isLatest()) return;
      if (!data.sessionId) {
        if (data.url && /^https:\/\//iu.test(data.url)) void Linking.openURL(data.url);
        return;
      }
      // A newer tap replaces one still waiting for its account.
      pendingOpen = null;
      const subjectId = data.subjectId ?? null;
      const where = notificationAccount(subjectId, accounts, account?.id ?? null);
      if (where.kind === "switch") {
        pendingOpen = { accountId: where.id, data, at: Date.now(), isLatest };
        switchAccount(where.id);
        return;
      }
      if (where.kind === "signIn") {
        // Its account is signed out: show its sign-in, and open the chat
        // once that account (and no other) signs in. A sign-in sheet that is
        // already open turns into this account's (the route is singular).
        noteRequestedLink(sessionPath(data), { subjectId, turnedAway: true, fromTap: true });
        const id = where.id;
        void chooseAccount(id).then(
          (outcome) => {
            if (outcome === "signIn" && isLatest())
              router.push({ pathname: "/add-account", params: { account: id } });
          },
          () => {},
        );
        return;
      }
      if (data.workspaceId) setWorkspaceId(data.workspaceId);
      // Signed out, the chat opens after its account signs in.
      noteRequestedLink(sessionPath(data), { subjectId, fromTap: true });
      openTapped(data);
    },
    [account, accounts, chooseAccount, setWorkspaceId, switchAccount],
  );

  // After an account switch for a tapped notification, finish opening it.
  // Noted, so a saved sign-in that turns out expired opens it after signing
  // back in.
  useEffect(() => {
    const target = pendingOpen;
    if (!target) return;
    const next = settleSwitchedTap(
      target.accountId,
      account?.id ?? null,
      status,
      target.at,
      Date.now(),
      target.isLatest,
    );
    if (next === "wait") return;
    pendingOpen = null;
    if (next === "drop") return;
    const data = target.data;
    const subjectId = data.subjectId ?? null;
    if (next === "signIn") {
      noteRequestedLink(sessionPath(data), { subjectId, turnedAway: true, fromTap: true });
      return;
    }
    noteRequestedLink(sessionPath(data), { subjectId, fromTap: true });
    if (data.workspaceId) setWorkspaceId(data.workspaceId);
    openTapped(data);
  }, [account?.id, setWorkspaceId, status]);

  // Each tapped notification opens once (a new subscription can replay the
  // last response), reading the latest account state through a ref.
  const openRef = useRef(open);
  openRef.current = open;
  const clientRef = useRef(client);
  clientRef.current = client;
  const subjectRef = useRef(account?.subjectId ?? null);
  subjectRef.current = account?.subjectId ?? null;
  const statusRef = useRef(status);
  useEffect(() => {
    statusRef.current = status;
  }, [status]);
  const handle = useCallback(
    (response: Notifications.NotificationResponse, isLatest: () => boolean) => {
      const id = response.notification.request.identifier;
      const action = response.actionIdentifier;
      const data = response.notification.request.content.data as PushData;
      if (action === APPROVE_ACTION || action === DENY_ACTION || action === REPLY_ACTION) {
        // Settled from the notification: confirm quietly, or open the session when
        // the action needs more than a button (several open, a full form).
        void afterTapAction(
          actOnNotification(clientRef.current, data, action, response.userText),
          isLatest,
          () => openRef.current(data, isLatest),
        )
          .then(async (settled) => {
            if (!settled) return;
            await Notifications.dismissNotificationAsync(id).catch(() => undefined);
            const readStartedAt = Date.now();
            const inbox = await clientRef.current.listInbox().catch(() => null);
            if (inbox) await syncInboxBadge({ ...inbox, readStartedAt }, subjectRef.current);
          })
          .catch(() => undefined);
        return;
      }
      openRef.current(data, isLatest);
    },
    [],
  );
  const respond = useCallback(
    (response: Notifications.NotificationResponse) => {
      const key = notificationTapKey({
        identifier: response.notification.request.identifier,
        date: response.notification.date,
        action: response.actionIdentifier,
      });
      if (handledResponses.has(key)) return;
      handledResponses.add(key);
      // Nothing should open this tap again: not a later launch, not a remount.
      Notifications.clearLastNotificationResponse();
      // From its arrival a newer tap supersedes this one: while it waits for
      // the accounts, runs its action or waits for an account switch.
      const isLatest = beginTap();
      // A tap that arrives before the saved accounts load waits for them, so
      // it is routed to the account it names rather than against an empty list.
      if (!readsLaunchTap(statusRef.current)) {
        heldResponses.push({ response, isLatest });
        return;
      }
      handle(response, isLatest);
    },
    [handle],
  );
  useEffect(() => {
    const subscription = Notifications.addNotificationResponseReceivedListener(respond);
    return () => subscription.remove();
  }, [respond]);

  useEffect(() => {
    if (!readsLaunchTap(status) || heldResponses.length === 0) return;
    const held = heldResponses;
    heldResponses = [];
    for (const each of held) handle(each.response, each.isLatest);
  }, [handle, status]);

  useEffect(() => {
    if (launchResponseHandled || !readsLaunchTap(status)) return;
    launchResponseHandled = true;
    void Notifications.getLastNotificationResponseAsync().then((response) => {
      if (response) respond(response);
    });
  }, [respond, status]);

  // The badge and Notification Center follow every read of the shared inbox,
  // coming to the foreground included (AppInboxProvider).

  // Tokens rotate: re-register the current ones, for the account in use and
  // for the others signed in on this phone.
  const voipToken = useNativeVoipToken(sharedCallAdapter());
  useEffect(() => {
    if (status !== "ready") return;
    let live = true;
    void refreshPushRegistration(client, currentPushDevice(voipToken), () => live);
    return () => {
      live = false;
    };
  }, [client, status, voipToken]);
  const accountsLoaded = status !== "loading";
  useEffect(() => {
    if (!accountsLoaded) return;
    let live = true;
    void otherAccountClients().then((others) => {
      for (const { client: other, signedIn } of others) {
        void refreshPushRegistration(other, currentPushDevice(voipToken), () => live && signedIn());
      }
    });
    return () => {
      live = false;
    };
  }, [accountsLoaded, otherAccountClients, voipToken]);

  return null;
}

/** The active account's inbox settings, shared by the Notifications and Inbox sections. */
export interface InboxSettingsState {
  settings: InboxSettings | null;
  /** Why the last change couldn't be saved. */
  problem: string | null;
  change: (next: Partial<InboxSettings>) => Promise<void>;
}

/** Loads the active account's inbox settings and saves changes to them. */
export function useInboxSettings(): InboxSettingsState {
  const { account, client, status } = useAccount();
  const [settings, setSettings] = useState<InboxSettings | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  useEffect(() => {
    if (status !== "ready") return;
    let live = true;
    client
      .getInboxSettings()
      .then((next) => {
        if (live) setSettings(next);
      })
      .catch(() => {
        if (live) setSettings(null);
      });
    return () => {
      live = false;
    };
  }, [client, status, account?.id]);
  const change = useCallback(
    async (next: Partial<InboxSettings>) => {
      if (!settings) return;
      const previous = settings;
      const wanted = { ...settings, ...next };
      setSettings(wanted);
      setProblem(null);
      try {
        setSettings(await client.updateInboxSettings(wanted));
      } catch {
        setSettings(previous);
        setProblem("That setting couldn't be saved. Try again.");
      }
    },
    [client, settings],
  );
  return { settings: status === "ready" ? settings : null, problem, change };
}

/**
 * The Inbox sections of Settings: what besides questions, approvals and agents'
 * notes the active account's inbox keeps, and what agents may do there. The
 * same settings as the web Inbox page.
 */
export function inboxSettingsSections({
  settings,
  problem,
  change,
}: InboxSettingsState): SettingsSection[] {
  // A server that doesn't know these settings yet leaves them out: show only what it keeps.
  const supportsReplies = typeof settings?.replies === "boolean";
  const supportsPausedGoals = typeof settings?.pausedGoals === "boolean";
  if (!settings) return [];
  const agentAccess: { id: InboxSettings["tidyPolicy"]; title: string; subtitle: string }[] = [
    {
      id: "own_sessions",
      title: "Clear their own notes",
      subtitle: "Or notes from agents they started",
    },
    { id: "any_agent", title: "Tidy any agent's notes", subtitle: "Clear notes that are done" },
    {
      id: "full_access",
      title: "Full access",
      subtitle: "See everything, snooze and clear it",
    },
  ];
  const agents: SettingsSection = {
    id: "inbox-agents",
    title: "What agents can do in your inbox",
    footer:
      problem ??
      "Agents never answer or approve for you. With full access, ask any agent to catch you up on your inbox and clear what's done.",
    rows: agentAccess.map((each) => ({
      kind: "choice" as const,
      id: `inbox-agents-${each.id}`,
      title: each.title,
      subtitle: each.subtitle,
      selected: settings.tidyPolicy === each.id,
      onPress: () => void change({ tidyPolicy: each.id }),
    })),
  };
  if (!supportsReplies && !supportsPausedGoals) return [agents];
  const inbox: SettingsSection = {
    id: "inbox",
    title: "Inbox",
    footer:
      "Questions, approvals and agents' notes always reach your inbox. Replies stay until you swipe them away.",
    rows: [
      ...(supportsReplies
        ? [
            {
              kind: "toggle" as const,
              id: "replies",
              title: "Replies",
              subtitle: "Each session's latest reply",
              value: settings.replies ?? false,
              onChange: (on: boolean) => void change({ replies: on }),
            },
          ]
        : []),
      ...(supportsPausedGoals
        ? [
            {
              kind: "toggle" as const,
              id: "paused-goals",
              title: "Paused goals",
              subtitle: "When an agent pauses a goal",
              value: settings.pausedGoals ?? false,
              onChange: (on: boolean) => void change({ pausedGoals: on }),
            },
          ]
        : []),
    ],
  };
  // A save problem shows under the last section, just below what was changed.
  return [inbox, agents];
}

/**
 * Looking at a session reads its replies and agent notes in the inbox (they
 * stay there until cleared). Needs-you items are untouched: those leave only
 * when answered.
 */
/**
 * Mark the chat's replies and notifications read in the inbox of `client`'s
 * account (`subjectId`), but only those its screens have shown
 * (`shownThrough`, by default how far they show now): one that arrived while
 * the reader looked at older messages, or before the history loaded, stays
 * unread, and so does its notice.
 */
export async function markSessionInboxRead(
  client: ChatClient<OpenGeniClient>,
  sessionId: string,
  subjectId: string | null,
  shownThrough: number | null = shownThroughFor(sessionId, subjectId),
): Promise<void> {
  if (shownThrough === null) return;
  const readStartedAt = Date.now();
  const inbox = await client.listInbox().catch(() => null);
  if (!inbox) return;
  const unread = inbox.items.filter(
    (item) =>
      item.sessionId === sessionId &&
      item.unread &&
      (item.kind === "reply" || item.kind === "notification") &&
      (item.eventSequence === null || item.eventSequence <= shownThrough),
  );
  if (unread.length === 0) return;
  await Promise.all(
    unread.map((item) => client.updateInboxItem(item.id, { seen: true }).catch(() => undefined)),
  );
  await syncInboxBadge({
    ...inbox,
    readStartedAt,
    items: inbox.items.map((item) =>
      unread.some((each) => each.id === item.id) ? { ...item, unread: false } : item,
    ),
  });
}

/**
 * The person's mute on a top-level session's replies: muted, its replies stop
 * reaching the inbox and the phone, while its notifications, questions and
 * approvals still arrive. Null where it doesn't apply or the server can't say,
 * so the menu only offers it where it works.
 */
export function useSessionRepliesMute(
  client: ChatClient<OpenGeniClient>,
  workspaceId: string,
  sessionId: string,
  topLevel: boolean,
): { muted: boolean; toggle: () => Promise<boolean | null> } | null {
  const [muted, setMuted] = useState<boolean | null>(null);
  const busy = useRef(false);
  useEffect(() => {
    setMuted(null);
    if (!topLevel) return;
    let current = true;
    client
      .getSessionInboxMute(workspaceId, sessionId)
      .then((value) => {
        if (current) setMuted(value.repliesMuted);
      })
      .catch(() => undefined);
    return () => {
      current = false;
    };
  }, [client, sessionId, topLevel, workspaceId]);
  const toggle = useCallback(async () => {
    if (muted === null || busy.current) return null;
    busy.current = true;
    try {
      const value = await client.setSessionInboxMute(workspaceId, sessionId, {
        repliesMuted: !muted,
      });
      setMuted(value.repliesMuted);
      const readStartedAt = Date.now();
      const inbox = await client.listInbox().catch(() => null);
      if (inbox) await syncInboxBadge({ ...inbox, readStartedAt });
      return value.repliesMuted;
    } catch {
      return null;
    } finally {
      busy.current = false;
    }
  }, [client, muted, sessionId, workspaceId]);
  return topLevel && muted !== null ? { muted, toggle } : null;
}
