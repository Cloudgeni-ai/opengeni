import { useNativeTimelineTheme } from "@opengeni/react-native/timeline";
import { Stack } from "expo-router";
import type { ReactNode } from "react";
import { TabScreen, tabHeaderOptions } from "@/app-tab-bar";
import { InboxCards } from "@/inbox-cards";
import { InboxList, useInboxWhileShown } from "@/inbox-list";
import { useAppDecisionCards } from "@/inbox-store";
import { AppThemeProvider } from "@/theme";

export default function InboxScreen() {
  return (
    <AppThemeProvider>
      <TabScreen tab="inbox">
        <Inbox />
      </TabScreen>
    </AppThemeProvider>
  );
}

const themed = (node: ReactNode) => <AppThemeProvider>{node}</AppThemeProvider>;

/* The person's stack of decision cards where a workspace has them turned on,
   else the inbox's rows. */
function Inbox() {
  const c = useNativeTimelineTheme().colors;
  const { store, stack } = useAppDecisionCards();
  useInboxWhileShown();
  const cards = store !== null && stack?.enabled === true;
  return (
    <>
      <Stack.Screen
        options={{
          title: "Inbox",
          // The stack draws its own title row: it doubles as the place to undo.
          headerShown: !cards,
          headerStyle: { backgroundColor: c.bg },
          headerTintColor: c.fg,
          headerShadowVisible: false,
          ...tabHeaderOptions(themed),
        }}
      />
      {cards ? <InboxCards store={store} stack={stack} /> : <InboxList />}
    </>
  );
}
