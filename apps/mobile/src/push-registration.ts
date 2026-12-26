import {
  isNativePushUnavailableError,
  type NativePushRule,
  type OpenGeniClient,
} from "@opengeni/sdk";

/**
 * What Settings says when turning on notifications or calls fails. A server
 * that can't push to this app build says so, and retrying won't change it, so
 * the message doesn't ask to try again. A build without push setup (no
 * Firebase file, no `aps-environment` entitlement) says that instead.
 */
export function pushRegistrationProblem(caught: unknown): string {
  if (isNativePushUnavailableError(caught)) {
    return "This server isn't set up to send notifications to this app.";
  }
  const message = caught instanceof Error ? caught.message : "";
  return /firebase|googleServicesFile|aps-environment|entitlement/iu.test(message)
    ? "This build of the app isn't set up for push notifications."
    : "Notifications couldn't be turned on. Try again.";
}

/**
 * The APNs environment this build's tokens belong to. It follows the
 * provisioning profile the app was signed with, not whether JavaScript runs in
 * development mode: a release build installed from Xcode still gets sandbox
 * tokens. `fromProfile` reads the embedded profile and is null when there is
 * none (App Store and TestFlight builds, which use production).
 */
export async function apnsEnvironment(
  fromProfile: () => Promise<string | null>,
  isDevelopmentBuild: boolean,
): Promise<"development" | "production"> {
  const profile = await fromProfile().catch(() => null);
  if (profile === "development" || profile === "production") return profile;
  return isDevelopmentBuild ? "development" : "production";
}

/**
 * Whether the device's stored registration is out of date and must be sent
 * again: a rotated push or VoIP token, or an APNs environment or app ID that
 * no longer matches this build. A stale environment makes Apple reject every
 * push, so it re-registers even when the tokens are unchanged.
 */
export function pushRegistrationIsStale(
  stored: {
    token: string;
    voipToken?: string | null | undefined;
    environment: string;
    appId: string;
  },
  current: {
    token: string;
    /** This build's VoIP token when calls need one, else null. */
    voipToken: string | null;
    environment: string;
    appId: string;
  },
): boolean {
  return (
    current.token !== stored.token ||
    (current.voipToken !== null && current.voipToken !== (stored.voipToken ?? null)) ||
    current.environment !== stored.environment ||
    current.appId !== stored.appId
  );
}

/** What this phone would register now; each part is read only once it is needed. */
export interface CurrentPushDevice {
  platform: "ios" | "android";
  appId: string;
  voipToken: string | null;
  token(): Promise<string | null>;
  environment(): Promise<"development" | "production">;
  /** Whether the phone may show notifications. */
  granted(): Promise<boolean>;
  isCallRule(rule: NativePushRule): boolean;
}

/**
 * Tokens rotate: send the current ones for one account when what its server
 * holds is out of date. The account's own choices stay as they are, and one
 * that never turned notifications on stays unregistered. `wanted` is asked
 * right before sending: false once the account signed out meanwhile. Never
 * rejects; the next launch tries again.
 */
export async function refreshPushRegistration(
  client: Pick<OpenGeniClient, "getNativePushDevice" | "registerNativePushDevice">,
  phone: CurrentPushDevice,
  wanted: () => boolean,
): Promise<void> {
  try {
    const device = await client.getNativePushDevice();
    if (!device || device.rules.length === 0 || !wanted()) return;
    if (!(await phone.granted()) && !device.rules.every(phone.isCallRule)) return;
    const token = await phone.token();
    if (!token) return;
    const environment = await phone.environment();
    const ios = phone.platform === "ios";
    const stale = pushRegistrationIsStale(device, {
      token,
      voipToken: ios && device.rules.some(phone.isCallRule) ? phone.voipToken : null,
      environment,
      appId: phone.appId,
    });
    if (!stale || !wanted()) return;
    await client.registerNativePushDevice({
      platform: phone.platform,
      appId: phone.appId,
      environment,
      token,
      rules: device.rules,
      voipToken: ios ? (phone.voipToken ?? device.voipToken ?? null) : null,
    });
  } catch {
    // No connection, or this account's sign-in has ended.
  }
}
