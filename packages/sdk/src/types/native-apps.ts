// --- Native app sign-in (authorization code + PKCE over the app's scheme) ----------------------

/** `office`: the Opengeni add-in for Excel, signed in from its task pane. */
export type NativeAppPlatform = "ios" | "android" | "macos" | "windows" | "linux" | "office";

export type NativeAppAuthorizeInput = {
  /**
   * Exactly `<registered scheme>://auth/callback`, or for the Office add-in the
   * deployment's own `<web origin>/office/auth-callback.html`.
   */
  redirectUri: string;
  /** Base64url SHA-256 of the app's code verifier. */
  codeChallenge: string;
  codeChallengeMethod: "S256";
  state?: string;
  platform: NativeAppPlatform;
  deviceName?: string;
};

/**
 * A sign-in for an app that can't receive a redirect (the Excel add-in on
 * desktop Office). The app shows `confirmationCode`, opens
 * `/native-sign-in?relay=<relayId>` in the person's browser, and polls with
 * its verifier until the browser approves.
 */
export type NativeAppRelayInput = {
  redirectUri: string;
  codeChallenge: string;
  codeChallengeMethod: "S256";
  platform: NativeAppPlatform;
  deviceName?: string;
};

export type NativeAppRelay = {
  relayId: string;
  /** Shown in the app; the person types it on the approval page. */
  confirmationCode: string;
  expiresAt: string;
};

/**
 * `approved` hands out the one-time code once (redeem it with
 * `exchangeNativeAppCode`); `gone` means expired, already taken or unknown.
 */
export type NativeAppRelayPoll =
  | { status: "pending" }
  | { status: "approved"; code: string }
  | { status: "refused" }
  | { status: "gone" };

export type NativeAppTokenInput = {
  code: string;
  codeVerifier: string;
  redirectUri: string;
};

export type NativeAppToken = {
  /** Sent as `Authorization: Bearer <accessToken>` (the client's `apiKey`). */
  accessToken: string;
  tokenType: "Bearer";
  expiresAt: string;
};

/**
 * What a signed-in app is pushed about, for sessions its person started:
 * `needs_input` (a question or an approval), `reply_ready` (a turn finished),
 * `failed` (a turn failed) and `agent` (the agent chose to notify).
 */
export type NativePushRule =
  | "needs_input"
  | "reply_ready"
  | "failed"
  | "agent"
  /** Agents working for this person may ring this phone (off unless the person turns it on). */
  | "call"
  /** Agents of other members of a shared workspace may ring it too; needs `call`. */
  | "call_members";

export type RegisterNativePushDeviceInput = {
  platform: NativeAppPlatform;
  /** The app's bundle identifier (iOS) or package name (Android). */
  appId: string;
  /** APNs environment of the build; FCM ignores it. */
  environment: "development" | "production";
  /** The APNs device token (hex) or FCM registration token. */
  token: string;
  rules: NativePushRule[];
  /** iOS PushKit token that agent calls ring; iOS keeps no call rules without it. */
  voipToken?: string | null;
};

/** This app credential's push registration. */
export type NativePushDevice = {
  platform: NativeAppPlatform;
  appId: string;
  environment: "development" | "production";
  token: string;
  rules: NativePushRule[];
  voipToken?: string | null;
  updatedAt: string;
};

/** Where an agent's call to a person stands. */
export type AgentCallState = "ringing" | "answered" | "declined" | "missed" | "cancelled";

/**
 * An agent ringing a person's phones (`call_user`). Only the person called can
 * read, answer or decline it. Answering opens the chat's voice call.
 */
export type AgentCall = {
  id: string;
  workspaceId: string;
  sessionId: string;
  /** Who the ring screen shows as calling. */
  callerLabel: string | null;
  /** Why the agent calls, in a few words. */
  reason: string;
  state: AgentCallState;
  ringUntil: string;
  createdAt: string;
  endedAt: string | null;
  /** Whether this phone (app credential) took the call; null when unknown. */
  answeredHere: boolean | null;
};

/**
 * Phones a product embedding Opengeni rings for agent calls itself, from the
 * `session.agentCall.ringing` webhook with its own push credentials. Agents
 * count them alongside the person's Opengeni app phones.
 */
export type AgentCallHostPhones = {
  /** How many of the person's phones the product rings for agents, 1..20. */
  phones: number;
  /** Whether agents working for other members of a shared workspace may ring them too. */
  teammates: boolean;
  updatedAt: string;
};
