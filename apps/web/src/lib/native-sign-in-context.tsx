import type { NativeAppPlatform } from "@opengeni/sdk";
import type { ChatClient } from "@opengeni/sdk";
import type { OpenGeniBrowserClient } from "@opengeni/sdk/browser";
import { createContext, useContext, type ReactNode } from "react";

/**
 * What the native app approval page needs: the signed-in person and the API.
 * It renders right after sign-in, ahead of the workspace gates, because a
 * device can be signed in before the person has any organization.
 */
export type NativeSignInContextValue = {
  client: ChatClient<OpenGeniBrowserClient>;
  email: string;
  /**
   * Let another person continue without leaving this address: sign out, or
   * where the browser can hold several accounts, choose or add another one.
   * Don't go elsewhere and load this address again: iOS
   * cuts off code that is still loading then, the recovery from a failed load
   * reloads the page that is open, and the request is gone.
   */
  switchAccount: () => void;
};
/** The app's request, as it arrives in the page URL. */
export type NativeSignInSearch = {
  redirect_uri?: string;
  code_challenge?: string;
  state?: string;
  platform?: NativeAppPlatform;
  device_name?: string;
  /** A relayed sign-in (the Excel add-in on desktop Office): approved with the code the app shows. */
  relay?: string;
};

const NATIVE_APP_PLATFORM_NAMES: ReadonlySet<unknown> = new Set<NativeAppPlatform>([
  "ios",
  "android",
  "macos",
  "windows",
  "linux",
  "office",
]);

export function isNativeAppPlatform(value: unknown): value is NativeAppPlatform {
  return NATIVE_APP_PLATFORM_NAMES.has(value);
}
const NativeSignInContext = createContext<NativeSignInContextValue | null>(null);
export function NativeSignInProvider({
  value,
  children,
}: {
  value: NativeSignInContextValue;
  children: ReactNode;
}) {
  return <NativeSignInContext.Provider value={value}>{children}</NativeSignInContext.Provider>;
}
export function useNativeSignInContext() {
  return useContext(NativeSignInContext);
}
