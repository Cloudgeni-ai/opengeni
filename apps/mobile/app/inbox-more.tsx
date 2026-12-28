import { Stack } from "expo-router";
import { InboxList, useInboxWhileShown } from "@/inbox-list";
import { AppThemeProvider } from "@/theme";
import { useNativeTimelineTheme } from "@opengeni/react-native/timeline";

/** What waits in the inbox beside the person's stack of decision cards. */
export default function InboxMoreScreen() {
  return (
    <AppThemeProvider>
      <InboxMore />
    </AppThemeProvider>
  );
}

function InboxMore() {
  const c = useNativeTimelineTheme().colors;
  useInboxWhileShown();
  return (
    <>
      <Stack.Screen
        options={{
          headerStyle: { backgroundColor: c.bg },
          headerTintColor: c.fg,
          headerShadowVisible: false,
          headerBackButtonDisplayMode: "minimal",
        }}
      />
      <InboxList />
    </>
  );
}
