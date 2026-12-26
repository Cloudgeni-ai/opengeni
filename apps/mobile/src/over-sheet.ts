import { useNavigation, useRoute } from "expo-router";
import { Platform } from "react-native";
import { closePage, type PageNavigation } from "@/close-page";

/** The pages the layout shows as a sheet over the page before them. */
export const SHEETS: ReadonlySet<string> = new Set([
  "add-account",
  "automation-new",
  "feedback",
  "session-cards/[id]",
  "voice-command",
  "workspaces",
]);

type Pages = { routes: readonly { key: string; name: string }[] };

/**
 * Whether this page was opened over a sheet, as by a link or a notification. iOS
 * shows it as one more sheet: lower than the status bar, and with no way back in
 * its header.
 */
export function isOverSheet(pages: Pages | undefined, key: string): boolean {
  const at = pages?.routes.findIndex((page) => page.key === key) ?? -1;
  if (Platform.OS !== "ios" || at < 1) return false;
  return pages!.routes.slice(0, at).some((page) => SHEETS.has(page.name));
}

export function useOverSheet(): boolean {
  const { key } = useRoute();
  return isOverSheet(useNavigation().getState(), key);
}

/** What every page starts from. A page with a button of its own on the left keeps that. */
export function pageOptions(page: {
  navigation: PageNavigation & { getState: () => Pages | undefined };
  route: { key: string };
}) {
  return {
    headerShown: true,
    ...(isOverSheet(page.navigation.getState(), page.route.key) && {
      unstable_headerLeftItems: () => [
        {
          type: "button" as const,
          label: "Close",
          accessibilityLabel: "Close",
          icon: { type: "sfSymbol" as const, name: "xmark" as const },
          onPress: () => closePage(page.navigation),
        },
      ],
    }),
  };
}
