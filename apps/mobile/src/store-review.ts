import * as Application from "expo-application";
import { Alert, Linking, Platform } from "react-native";

/**
 * Whether this is the app people install from the App Store or Google Play.
 * `ai.opengeni.app` is the Play app, but a development build on iOS.
 */
export function isStoreApp(
  applicationId = Application.applicationId,
  platform: string = Platform.OS,
): boolean {
  return applicationId === (platform === "android" ? "ai.opengeni.app" : "ai.opengeni.ios");
}

export function canOpenLabRoutes(
  development: boolean,
  applicationId = Application.applicationId,
  platform: string = Platform.OS,
): boolean {
  return development || !isStoreApp(applicationId, platform);
}

export function openOpengeniPrivacyPolicy(): void {
  void Linking.openURL("https://opengeni.ai/privacy").catch(() => {
    Alert.alert("Couldn't open the privacy policy", "Visit opengeni.ai/privacy in your browser.");
  });
}
