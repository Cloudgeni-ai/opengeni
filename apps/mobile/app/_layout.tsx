import { PurchasePresentationProvider } from "@opengeni/react/app/lib/purchase-presentation";
import { OpenGeniMessagesProvider } from "@opengeni/react/messages";
import { useRetainedReads } from "@opengeni/react/session";
import { OpenGeniNativePendingSends, OpenGeniReactNativeProvider } from "@opengeni/react-native";
import { forgetPictures } from "@opengeni/react-native/expo";
import { DefaultTheme, Stack, ThemeProvider, router, usePathname } from "expo-router";
import { StatusBar } from "expo-status-bar";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ActivityIndicator, useColorScheme, View } from "react-native";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import { SafeAreaProvider } from "react-native-safe-area-context";
import { AccountProvider, useAccount } from "@/account";
import { AiConsentProvider, AiConsentScreen } from "@/ai-consent";
import { restoreAppearance } from "@/appearance";
import { CallProvider } from "@/call";
import { AppInboxProvider, useDecisionCardsOn } from "@/inbox-store";
import { restoreOutsideCallTarget } from "@/call-preferences";
import { AppLinkRouting } from "@/app-link-routing";
import { FeedbackHost } from "@/feedback/host";
import { AppKeyboardProvider } from "@/keyboard-frame";
import { MeetingRecorderProvider } from "@/meetings";
import { SessionsDrawerBackdrop, SessionsDrawerHost } from "@/sessions-drawer";
import { NotificationRouting, notifyUnsentMessage } from "@/notifications";
import { pageOptions } from "@/over-sheet";
import { phoneLocale } from "@/phone-locale";
import { settleNotedRequest, subscribeRequested, whileSigningIn } from "@/sign-in-return";
import { canOpenLabRoutes } from "@/store-review";
import { pageBackground } from "@/theme";

// A link opened from outside lands on its screen with Home underneath, so Back works.
export const unstable_settings = { initialRouteName: "index" };

void restoreAppearance();
void restoreOutsideCallTarget();
// Pictures are kept only while the app runs.
forgetPictures();

function NativeEnvironment({ children }: { children: React.ReactNode }) {
  const { adapters, client, account, status } = useAccount();
  // Each signed-in account has its own client, so a conversation opened a
  // moment ago draws at once from memory and refreshes behind it. Switching or
  // signing out replaces the client, which drops everything kept.
  useRetainedReads(client);
  const loading = (
    <View style={{ flex: 1, alignItems: "center", justifyContent: "center" }}>
      <ActivityIndicator />
    </View>
  );
  // Hydrating a second storage namespace unmounts all consumers. Leave the
  // one-shot system answer with native until we know which store to mount.
  if (!account && status === "loading") return loading;
  return (
    <OpenGeniReactNativeProvider adapters={adapters} loadingFallback={loading}>
      {children}
    </OpenGeniReactNativeProvider>
  );
}

/**
 * Sends the signed-in account's messages that were written without a
 * connection, once it is back, for chats that are not open (an open chat
 * sends its own). Only with a signed-in client, so none is refused.
 */
function PendingSends() {
  const { status, account, client } = useAccount();
  if (status !== "ready" || !account) return null;
  const subjectId = account.subjectId;
  return (
    <OpenGeniNativePendingSends
      key={account.id}
      client={client}
      onSendFailed={(target) => {
        // Named after its chat; a title that can't be read leaves it plain.
        void client
          .getSession(target.workspaceId, target.sessionId)
          .then(
            (session) => session.title,
            () => null,
          )
          .then((chatTitle) => notifyUnsentMessage({ ...target, subjectId, chatTitle }));
      }}
    />
  );
}

/**
 * Opens the place a link or notification asked for once an account has
 * signed in, when it was turned away to sign in first.
 */
function SignInReturn() {
  const { status, account, accessCheckedAt, reload } = useAccount();
  const accountId = account?.id ?? null;
  const subjectId = account?.subjectId ?? null;
  // The sign-in's return address passes through to Home; the place waits.
  // (It waits for the sign-in sheet to close too: see holdForSignInSheet.)
  const signingIn = whileSigningIn(usePathname());
  // The place last rechecked, so each is checked once.
  const rechecked = useRef<number | null>(null);
  useEffect(() => {
    if (signingIn) return;
    const settle = () => {
      const next = settleNotedRequest(
        status,
        accountId ? { id: accountId, subjectId, checkedAt: accessCheckedAt } : null,
      );
      if (next.open) router.push(next.open as never);
      // Shown under a sign-in last checked before it was asked for: check it
      // again, so one that has expired since keeps the place for its sign-in.
      if (next.recheck !== null && rechecked.current !== next.recheck) {
        rechecked.current = next.recheck;
        void reload();
      }
    };
    settle();
    return subscribeRequested(settle);
  }, [status, accountId, subjectId, accessCheckedAt, reload, signingIn]);
  return null;
}

/**
 * The navigator paints every page's background, light grey unless told
 * otherwise. It showed below Home in dark mode wherever the page itself
 * didn't reach. Only the background: the pages set their own headers.
 */
function PageBackground({ children }: { children: ReactNode }) {
  const background = pageBackground(useColorScheme());
  const theme = useMemo(
    () => ({ ...DefaultTheme, colors: { ...DefaultTheme.colors, background } }),
    [background],
  );
  return <ThemeProvider value={theme}>{children}</ThemeProvider>;
}

/** What every page is drawn in. */
const pageLayout = ({ children }: { children: ReactNode }) => (
  <AiConsentScreen>{children}</AiConsentScreen>
);

/**
 * Screens that need an account (src/sign-in-return.ts lists them) open only
 * signed in or while the account loads. Signed out, a link or notification
 * to one lands on Home, which is the sign-in, instead of a screen the server
 * refuses; the place is opened after signing in.
 */
function AppStack() {
  const { status } = useAccount();
  const cards = useDecisionCardsOn();
  // Whether a page has the native header is said here, not by the page: over a
  // sheet, iOS starts a page afresh when that changes, which takes back what the
  // page itself said, and so on without end.
  return (
    <Stack screenOptions={pageOptions} screenLayout={pageLayout}>
      <Stack.Screen name="index" options={{ title: "Opengeni" }} />
      <Stack.Protected guard={canOpenLabRoutes(__DEV__)}>
        <Stack.Screen name="lab" />
        <Stack.Screen name="lab-call" />
        {/* As the Inbox: its own title row, and a swipe right belongs to the card. */}
        <Stack.Screen
          name="lab-cards"
          options={{ headerShown: false, gestureEnabled: false, animation: "none" }}
        />
        <Stack.Screen name="lab-meeting" />
        <Stack.Screen name="lab-app-review" />
      </Stack.Protected>
      <Stack.Screen
        name="add-account"
        // One sign-in sheet at a time: pushing it again goes to the open one.
        dangerouslySingular
        options={{ headerShown: false, presentation: "modal" }}
      />
      <Stack.Screen name="feedback" options={{ headerShown: false, presentation: "modal" }} />
      {/* Open signed out too: deleting the only account signs it out, and the
          confirmation must stay on screen until Done. */}
      <Stack.Screen name="delete-account" options={{ title: "Delete account" }} />
      <Stack.Screen
        name="open"
        options={{
          headerShown: false,
          animation: "none",
          presentation: "transparentModal",
        }}
      />
      <Stack.Protected guard={status !== "signedOut"}>
        {/* The chats menu opens as a drawer (SessionsDrawerHost); this
            page is for links straight to it, and leaves with the back swipe. */}
        <Stack.Screen name="sessions" options={{ title: "Sessions" }} />
        <Stack.Screen
          name="inbox"
          // The stack of cards draws its own title row: it doubles as the place to undo.
          options={{ title: "Inbox", animation: "none", headerShown: !cards }}
        />
        <Stack.Screen name="inbox-more" options={{ title: "Also in your inbox" }} />
        {/* The bottom bar's places sit above Home and swap in place, like
            tabs, so they appear without a slide. */}
        <Stack.Screen name="artifacts" options={{ title: "Artifacts", animation: "none" }} />
        <Stack.Screen name="artifact/[id]" options={{ title: "" }} />
        <Stack.Screen name="meetings" options={{ title: "Meetings", animation: "none" }} />
        <Stack.Screen name="meeting/[id]" options={{ title: "" }} />
        <Stack.Screen name="automations" options={{ title: "Automations" }} />
        <Stack.Screen name="automation/[id]" options={{ title: "" }} />
        <Stack.Screen name="runs/[id]" options={{ title: "" }} />
        <Stack.Screen
          name="automation-new"
          // A page sheet like Feedback: it opens with the keyboard up, and
          // a detented form sheet fights the keyboard over the layout.
          options={{ headerShown: false, presentation: "modal" }}
        />
        <Stack.Screen name="session/[id]" options={{ title: "" }} />
        <Stack.Screen
          name="session-cards/[id]"
          // A page sheet over its chat, once however fast the chip is pressed.
          dangerouslySingular
          options={{ headerShown: false, presentation: "modal" }}
        />
        <Stack.Screen name="settings" options={{ title: "Settings" }} />
        <Stack.Screen name="ai-providers" options={{ title: "AI providers" }} />
        <Stack.Screen
          name="voice-command"
          // A page sheet, like a new automation: it opens with the keyboard up.
          options={{ headerShown: false, presentation: "modal" }}
        />
        <Stack.Screen name="wake-phrase" options={{ title: "" }} />
        <Stack.Screen
          name="workspaces"
          options={{
            title: "Workspaces",
            headerShown: false,
            presentation: "formSheet",
            sheetAllowedDetents: [0.55, 1],
            sheetGrabberVisible: true,
          }}
        />
        <Stack.Screen name="call" options={{ headerShown: false }} />
      </Stack.Protected>
    </Stack>
  );
}

export default function RootLayout() {
  // iOS restarts the app when the person changes their language or region.
  const [locale] = useState(phoneLocale);
  return (
    // The phone app never offers purchases: chats and errors say what is
    // missing without a way to buy it, as the hosted pages it opens do.
    <PurchasePresentationProvider showPurchasePrompts={false}>
      <OpenGeniMessagesProvider locale={locale}>
        <GestureHandlerRootView style={{ flex: 1 }}>
          <SafeAreaProvider>
            <AppKeyboardProvider>
              <AccountProvider>
                <NativeEnvironment>
                  <AiConsentProvider>
                    <MeetingRecorderProvider>
                      <AppInboxProvider>
                        <CallProvider>
                          {/* oxlint-disable-next-line react/style-prop-object -- expo-status-bar takes a string */}
                          <StatusBar style="auto" />
                          <NotificationRouting />
                          <AppLinkRouting />
                          <SignInReturn />
                          <FeedbackHost />
                          <PendingSends />
                          <SessionsDrawerBackdrop>
                            <PageBackground>
                              <AppStack />
                            </PageBackground>
                          </SessionsDrawerBackdrop>
                          {/* After the navigator, so the drawer covers its header. */}
                          <SessionsDrawerHost />
                        </CallProvider>
                      </AppInboxProvider>
                    </MeetingRecorderProvider>
                  </AiConsentProvider>
                </NativeEnvironment>
              </AccountProvider>
            </AppKeyboardProvider>
          </SafeAreaProvider>
        </GestureHandlerRootView>
      </OpenGeniMessagesProvider>
    </PurchasePresentationProvider>
  );
}
