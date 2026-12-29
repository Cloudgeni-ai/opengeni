// Which parts of the session UI a surface shows. The web app shows everything;
// an embed picks a preset and switches single features on or off. A feature
// also needs the server and the person's permissions to allow it, which the
// components check themselves; a switch can only hide, never grant.
import { createContext, useContext, useMemo, type ReactNode } from "react";

export type SessionUiFeatures = Readonly<{
  /**
   * The chat list: search, filters, projects, pins, archive, subagent rows.
   * Off, the new-chat page also leaves out its project picker and recent chats.
   */
  chatList: boolean;
  /**
   * The session panel beside the chat: files, terminal, desktop, browser and
   * computer viewers, artifacts, the agent inspector. Loaded on demand.
   */
  dock: boolean;
  /** The workspace-admin access indicator and grant dialog in the header. */
  adminAccess: boolean;
  /**
   * Page-wide keyboard shortcuts and the ⌘K command menu (⌘/Ctrl+⇧O for a new
   * chat, ⌘/Ctrl+K, next and previous chat, the shortcut sheet).
   */
  keyboardShortcuts: boolean;
  /** The Opengeni logo and wordmark at the top of the chat list and the mobile header. */
  brand: boolean;
  /**
   * Opengeni's suggested first tasks under the new-chat composer (connect
   * Slack, GitHub or Linear, schedule a brief, and so on).
   */
  starters: boolean;
  /**
   * Share in the chat header: a read-only link to the chat's conversation
   * so far, which anyone holding it can open. The server can turn links off.
   */
  shareLinks: boolean;
  /**
   * The "Add credits" button on the new-chat page, for people who manage
   * billing where Opengeni bills by card. Off, the credits notice still shows
   * when the chosen model's credits run out.
   */
  addCredits: boolean;
  /**
   * The calm workbench: a chat header with who can see the chat (an icon)
   * and its agent beside the title, and on the right only a subscription
   * chat's account, Share, the panel and "…" (no status; machine and Find in
   * "…"; the composer names the model), a session panel that opens
   * one tool at a time from a short list (with the chat's Details), and
   * chats side by side where the surface has room. Off: the header shows
   * the model, machine, Find and status, and the panel has a tab strip.
   */
  workbench: boolean;
  /**
   * After Claude refused a request, the failed-chat banner names Claude, says
   * what the person can do and shows Claude's reason under Details. Off, it
   * says only that the model provider declined the request. The same switch
   * says that OpenAI blocked an answer; off, the model reads as temporarily
   * unavailable.
   */
  refusalAdvice: boolean;
  /**
   * Over the composer, how many of the person's decision cards wait in the
   * chat and the chats below it, and those cards over the chat. Off, the chat
   * doesn't keep the person's cards up to date by itself either.
   */
  waitingCards: boolean;
}>;

export type SessionUiPreset = "app" | "companion" | "embed";

export const SESSION_UI_PRESETS: Readonly<Record<SessionUiPreset, SessionUiFeatures>> = {
  /** The web app and the desktop app. */
  app: {
    chatList: true,
    dock: true,
    adminAccess: true,
    keyboardShortcuts: true,
    brand: true,
    starters: true,
    shareLinks: true,
    addCredits: true,
    workbench: true,
    refusalAdvice: true,
    waitingCards: true,
  },
  /**
   * First-party side panes (the Excel add-in): everything but admin access,
   * page-wide keyboard shortcuts, the new-chat page's "Add credits" button and
   * the chat's own decision cards.
   */
  companion: {
    chatList: true,
    dock: true,
    adminAccess: false,
    keyboardShortcuts: false,
    brand: true,
    starters: true,
    shareLinks: true,
    addCredits: false,
    workbench: true,
    refusalAdvice: true,
    waitingCards: false,
  },
  /**
   * A customer product page (the default): the chat list, chats and composer,
   * without Opengeni's brand and suggested tasks, the session panel, admin
   * access, share links, page-wide shortcuts, the workbench layout or the
   * chat's own decision cards until the host turns them on.
   */
  embed: {
    chatList: true,
    dock: false,
    adminAccess: false,
    keyboardShortcuts: false,
    brand: false,
    starters: false,
    shareLinks: false,
    addCredits: true,
    workbench: false,
    refusalAdvice: false,
    waitingCards: false,
  },
};

/** Feature switches a host may pass, including names from earlier releases. */
export type SessionUiFeatureOverrides = Partial<SessionUiFeatures> & {
  /** @deprecated Use `keyboardShortcuts`. */
  newChatShortcut?: boolean | undefined;
  /**
   * A chip above each of the person's messages for every repository that
   * message attached to the chat (picked in the composer or named in its
   * text). Default on, except in the `embed` preset. Not in the preset table,
   * so the shared page code stays small; the chat route resolves it.
   */
  messageRepositories?: boolean | undefined;
};

/** The surface's features, its preset and the switches the chat route resolves. */
type SessionUiSurface = SessionUiFeatures & {
  preset?: SessionUiPreset;
  messageRepositories?: boolean | undefined;
};

export const SessionUiFeaturesContext = createContext<SessionUiSurface>(SESSION_UI_PRESETS.app);

export function SessionUiFeaturesProvider(props: {
  preset?: SessionUiPreset | undefined;
  features?: SessionUiFeatureOverrides | undefined;
  children?: ReactNode;
}) {
  const preset = props.preset ?? "app";
  const { newChatShortcut, ...current } = props.features ?? {};
  const overrides: Partial<SessionUiFeatures> =
    newChatShortcut === undefined || current.keyboardShortcuts !== undefined
      ? current
      : { ...current, keyboardShortcuts: newChatShortcut };
  const value = useMemo(
    () => ({ ...SESSION_UI_PRESETS[preset], ...overrides, preset }),
    // Hosts often pass an inline object; compare by content.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [preset, JSON.stringify(overrides)],
  );
  return (
    <SessionUiFeaturesContext.Provider value={value}>
      {props.children}
    </SessionUiFeaturesContext.Provider>
  );
}

/** Whether this surface shows a feature. Without a provider: the web app's full UI. */
export function useSessionUiFeature(feature: keyof SessionUiFeatures): boolean {
  return useContext(SessionUiFeaturesContext)[feature];
}

/**
 * Turns features off for part of the surface, such as the chat beside a
 * Site, which has no room for the session panel. It only hides: a feature
 * the surrounding surface leaves off stays off.
 */
export function SessionUiFeaturesOff(props: {
  features: readonly (keyof SessionUiFeatures)[];
  children?: ReactNode;
}) {
  const parent = useContext(SessionUiFeaturesContext);
  const key = props.features.join(",");
  const value = useMemo(
    () => ({
      ...parent,
      ...Object.fromEntries(
        key
          .split(",")
          .filter(Boolean)
          .map((feature) => [feature, false]),
      ),
    }),
    [key, parent],
  );
  return (
    <SessionUiFeaturesContext.Provider value={value}>
      {props.children}
    </SessionUiFeaturesContext.Provider>
  );
}
