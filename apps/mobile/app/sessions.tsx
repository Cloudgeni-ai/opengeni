import { useNativeTimelineTheme } from "@opengeni/react-native/timeline";
import { Stack, useFocusEffect, useLocalSearchParams } from "expo-router";
import { useCallback, useState } from "react";
import { SessionsMenu } from "@/sessions-menu";
import { AppThemeProvider } from "@/theme";

/**
 * The chats menu as a page, for links straight to it. The app opens it as a
 * side drawer that follows the finger (`openSessionsDrawer`); this page slides
 * in like any other, so the iOS back swipe leaves it.
 */
export default function SessionsScreen() {
  return (
    <AppThemeProvider>
      <SessionsPage />
    </AppThemeProvider>
  );
}

function SessionsPage() {
  const c = useNativeTimelineTheme().colors;
  const { search } = useLocalSearchParams<{ search?: string }>();
  const [refreshSignal, setRefreshSignal] = useState(0);
  useFocusEffect(
    useCallback(() => {
      setRefreshSignal((value) => value + 1);
    }, []),
  );
  return (
    <>
      <Stack.Screen
        options={{
          title: "Sessions",
          headerStyle: { backgroundColor: c.bg },
          headerTintColor: c.fg,
          headerShadowVisible: false,
        }}
      />
      <SessionsMenu refreshSignal={refreshSignal} focusSearchSignal={search === "1" ? 1 : 0} />
    </>
  );
}
