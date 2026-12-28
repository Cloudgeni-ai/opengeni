import {
  Button,
  fontStyle,
  IconButton,
  NativeZoomableImage,
  pictureId,
  SessionHeaderTitle,
  useNativeTimelineTheme,
} from "@opengeni/react-native/timeline";
import { isDeletedArtifactError } from "@opengeni/react-native/timeline/previews";
import type { ArtifactCatalogItem, ArtifactCatalogKind } from "@opengeni/sdk";
import * as Crypto from "expo-crypto";
import * as Haptics from "expo-haptics";
import { Stack, router, useFocusEffect, useLocalSearchParams } from "expo-router";
import { useCallback, useEffect, useRef, useState } from "react";
import { ActivityIndicator, Alert, Linking, Platform, Share, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { WebView, type WebViewMessageEvent } from "react-native-webview";
import { useAccount } from "@/account";
import { appSessionPath } from "@/app-links";
import { openLinkFromApp } from "@/app-link-registry";
import { downloadArtifact } from "@/artifact-download";
import { useDownloadSlot } from "@/download-slot";
import {
  artifactChanged,
  cachedArtifact,
  loadArtifactItem,
  useHeldArtifact,
} from "@/artifact-library";
import {
  artifactMenu,
  artifactWebUrl,
  deleteConfirmation,
  fileOpensInline,
  isNativeFileViewReady,
  nativeViewPath,
  viewerKeepsNavigation,
  viewerMode,
  viewerLinkDestination,
  viewerPath,
  type ArtifactMenuAction,
  type ArtifactMenuItem,
} from "@/artifacts";
import { signInWebViews } from "@/artifact-web-session";
import { copyText } from "@/clipboard";
import { NativeMenu, type MenuAction } from "@/native-menu";
import { refreshSidebarLayout, sidebarLayoutKey } from "@/sidebar-layout";
import { AppThemeProvider } from "@/theme";
import { hostedUrl, openOnWeb } from "@/web-links";

const KINDS: readonly ArtifactCatalogKind[] = [
  "site",
  "document",
  "presentation",
  "spreadsheet",
  "image",
  "file",
];

export default function ArtifactViewerScreen() {
  return (
    <AppThemeProvider>
      <ArtifactViewer />
    </AppThemeProvider>
  );
}

const themed = (node: React.ReactNode) => <AppThemeProvider>{node}</AppThemeProvider>;

/* One artifact, full screen: a Site or editor in the web app's own page, an
   image zoomable, a file as the system draws it. Share in the header, and the
   web library's ⋯ menu beside it. */
function ArtifactViewer() {
  const theme = useNativeTimelineTheme();
  const c = theme.colors;
  const insets = useSafeAreaInsets();
  const { client, account, accessContext, config, workspaceId: currentWorkspaceId } = useAccount();
  const params = useLocalSearchParams<{
    id: string;
    kind?: string;
    workspaceId?: string;
    title?: string;
    from?: string;
    /** A Site's own page to open at (a sidebar link's path). */
    page?: string;
  }>();
  const workspaceId = params.workspaceId || currentWorkspaceId || "";
  // A repeated query value arrives as a list; only a single page is used.
  const page = typeof params.page === "string" ? params.page : undefined;
  const kind = KINDS.find((each) => each === params.kind) ?? "file";
  const [item, setItem] = useHeldArtifact(client, () =>
    workspaceId ? cachedArtifact(client, workspaceId, kind, params.id) : null,
  );
  const [problem, setProblem] = useState<string | null>(null);
  const [deleted, setDeleted] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [webFileMissing, setWebFileMissing] = useState(false);
  /* One download at a time, stopped when the screen loses focus (Open chat
     keeps it mounted under the chat), closes or the account changes. */
  const { busy, start: startDownload, cancel: cancelDownload } = useDownloadSlot(client);
  useFocusEffect(useCallback(() => cancelDownload, [cancelDownload]));

  useEffect(() => {
    if (!workspaceId) return;
    let active = true;
    setProblem(null);
    setDeleted(false);
    void loadArtifactItem(client, workspaceId, item?.kind ?? kind, params.id, params.title)
      .then((next) => active && setItem(next))
      .catch((caught: unknown) => {
        if (!active) return;
        setDeleted(isDeletedArtifactError(caught));
        // A row already shown stays; only a first open says it couldn't.
        setProblem(caught instanceof Error ? caught.message : "This artifact couldn't open.");
      });
    return () => {
      active = false;
    };
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- the address names what is loaded
  }, [attempt, client, params.id, workspaceId]);

  // Opening an app records the open, as on web: it clears the app's sidebar dot.
  useEffect(() => {
    if (!workspaceId || kind !== "site") return;
    void client.recordSiteOpened(workspaceId, params.id).catch(() => undefined);
  }, [client, kind, params.id, workspaceId]);

  const url = item && account ? artifactWebUrl(account.baseUrl, workspaceId, item) : null;
  const menu = item
    ? artifactMenu(item, {
        accessContext,
        workspaceId,
        fromSessionId: params.from ?? null,
        pinKnown: item.pinned !== undefined,
        canExport: config?.artifactExport !== false,
      })
    : [];

  const share = useCallback(() => {
    if (!url) return;
    void Share.share(Platform.OS === "ios" ? { url } : { message: url });
  }, [url]);

  const run = useCallback(
    async (action: ArtifactMenuAction) => {
      if (!item) return;
      switch (action) {
        case "open-chat":
          if (item.sourceSessionId)
            router.push(appSessionPath(item.sourceSessionId, workspaceId, null));
          return;
        case "pin":
        case "unpin": {
          const pinned = action === "pin";
          await client.updateArtifactPin(workspaceId, item.kind, item.id, pinned);
          const next = { ...item, pinned };
          setItem(next);
          artifactChanged(client, workspaceId, item, next);
          // The side menu's Pinned apps follow at once.
          if (account && item.kind === "site")
            void refreshSidebarLayout(
              client,
              sidebarLayoutKey(account.id, workspaceId),
              workspaceId,
            );
          void Haptics.selectionAsync();
          return;
        }
        case "duplicate": {
          const copy = await client.duplicateWorkspaceArtifact(workspaceId, item.id, {
            idempotencyKey: Crypto.randomUUID(),
          });
          Alert.alert("Duplicated", copy.artifact.title, [
            { text: "Done", style: "cancel" },
            {
              text: "Open",
              onPress: () =>
                router.push(
                  viewerPath({
                    id: copy.artifact.id,
                    kind: "site",
                    workspaceId,
                    title: copy.artifact.title,
                  }),
                ),
            },
          ]);
          return;
        }
        case "copy-link":
          if (url) {
            await copyText(url);
            void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
          }
          return;
        case "download":
          await startDownload((signal) => downloadArtifact(client, workspaceId, item, signal));
          return;
        case "delete": {
          const words = deleteConfirmation(item);
          Alert.alert(words.title, words.message, [
            { text: "Cancel", style: "cancel" },
            {
              text: words.confirm,
              style: "destructive",
              onPress: () =>
                void client
                  .archiveEditableArtifact(workspaceId, item.id)
                  .then(() => {
                    artifactChanged(client, workspaceId, item, null);
                    router.back();
                  })
                  .catch((caught: unknown) => failed("Couldn't delete", caught)),
            },
          ]);
          return;
        }
      }
    },
    [account, client, item, setItem, startDownload, url, workspaceId],
  );
  const runAction = useRef(run);
  runAction.current = run;
  const press = (action: ArtifactMenuAction) =>
    void runAction.current(action).catch((caught: unknown) => failed(failureTitle(action), caught));

  const menuKey = menu.map((entry) => entry.id).join("|");
  const androidRight = useCallback(
    () => (
      <View style={{ flexDirection: "row", alignItems: "center" }}>
        <IconButton icon="share" accessibilityLabel="Share" onPress={share} />
        {menu.length > 0 ? (
          <NativeMenu
            actions={menu.map(menuAction)}
            onPressAction={({ nativeEvent }) => press(nativeEvent.event as ArtifactMenuAction)}
          >
            <IconButton icon="ellipsis" accessibilityLabel="More" busy={busy} />
          </NativeMenu>
        ) : null}
      </View>
    ),
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- handlers are read live
    [menuKey, share, busy],
  );

  // An app with an icon shows it beside its name, as a chat does.
  const appTitle = item?.avatar
    ? themed(
        <SessionHeaderTitle
          title={item.title}
          status={null}
          avatar={{ avatar: item.avatar, name: item.title, workspaceId, seed: item.id }}
        />,
      )
    : null;
  const header = (
    <Stack.Screen
      options={{
        title: item?.title ?? params.title ?? "",
        ...(appTitle ? { headerTitle: () => appTitle } : {}),
        headerStyle: { backgroundColor: c.bg },
        headerTintColor: c.fg,
        headerShadowVisible: false,
        ...(item
          ? Platform.OS === "ios"
            ? {
                unstable_headerRightItems: () => [
                  {
                    type: "button" as const,
                    label: "Share",
                    accessibilityLabel: "Share",
                    icon: { type: "sfSymbol" as const, name: "square.and.arrow.up" as const },
                    onPress: share,
                  },
                  ...(menu.length > 0
                    ? [
                        {
                          type: "menu" as const,
                          label: "More",
                          accessibilityLabel: "More",
                          icon: { type: "sfSymbol" as const, name: "ellipsis" as const },
                          menu: { items: iosMenuItems(menu, press) },
                        },
                      ]
                    : []),
                ],
              }
            : { headerRight: () => themed(androidRight()) }
          : {}),
      }}
    />
  );

  let content: React.ReactNode;
  if (!item) {
    content = deleted ? (
      <Problem message="This file was deleted. It can't be opened anymore." />
    ) : problem ? (
      <Problem message={problem} onRetry={() => setAttempt((value) => value + 1)} />
    ) : (
      <ActivityIndicator style={{ marginTop: 48 }} color={c["fg-muted"]} />
    );
  } else {
    const mode = viewerMode(item.kind);
    // Sites, editors and HTML pages show in the web app's own page; an HTML
    // file falls back to the file itself on a server without that page.
    const webPath =
      webFileMissing && mode === "file" ? null : nativeViewPath(workspaceId, item, page);
    content =
      mode === "image" ? (
        <ImageView workspaceId={workspaceId} item={item} />
      ) : !webPath ? (
        <FileView workspaceId={workspaceId} item={item} />
      ) : account ? (
        <WebPageView
          account={account}
          path={webPath}
          from={params.from}
          {...(mode === "file" ? { onPageMissing: () => setWebFileMissing(true) } : {})}
          fallbackPath={
            url
              ? `${new URL(url).pathname}${item.kind === "site" && page ? `?page=${encodeURIComponent(page)}` : ""}`
              : "/"
          }
        />
      ) : null;
  }
  return (
    <>
      {header}
      <View style={{ flex: 1, backgroundColor: c.bg, paddingBottom: insets.bottom }}>
        {content}
        {busy ? (
          <View
            pointerEvents="none"
            style={{ position: "absolute", top: 12, left: 0, right: 0, alignItems: "center" }}
          >
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: 8,
                paddingHorizontal: 14,
                paddingVertical: 8,
                borderRadius: 18,
                backgroundColor: c["surface-2"],
              }}
            >
              <ActivityIndicator size="small" color={c["fg-muted"]} />
              <Text style={{ ...fontStyle(theme, 500), fontSize: 13, color: c.fg }}>
                Preparing download
              </Text>
            </View>
          </View>
        ) : null}
      </View>
    </>
  );
}

function failureTitle(action: ArtifactMenuAction): string {
  switch (action) {
    case "download":
      return "Couldn't download";
    case "duplicate":
      return "Couldn't duplicate";
    case "pin":
      return "Couldn't pin";
    case "unpin":
      return "Couldn't unpin";
    default:
      return "Something went wrong";
  }
}

function failed(title: string, caught: unknown) {
  Alert.alert(title, caught instanceof Error ? caught.message : undefined);
}

function menuAction(entry: ArtifactMenuItem): MenuAction {
  return {
    id: entry.id,
    title: entry.title,
    image: entry.symbol as MenuAction["image"],
    ...(entry.destructive ? { attributes: { destructive: true } } : {}),
  };
}

/** The ⋯ menu as iOS header items, its groups as inline sections. */
function iosMenuItems(menu: ArtifactMenuItem[], press: (action: ArtifactMenuAction) => void) {
  const sections: ArtifactMenuItem[][] = [];
  for (const entry of menu) {
    const last = sections.at(-1);
    if (last && last[0]!.section === entry.section) last.push(entry);
    else sections.push([entry]);
  }
  const action = (entry: ArtifactMenuItem) => ({
    type: "action" as const,
    label: entry.title,
    icon: { type: "sfSymbol" as const, name: entry.symbol },
    ...(entry.destructive ? { destructive: true } : {}),
    onPress: () => press(entry.id),
  });
  return sections.length === 1
    ? sections[0]!.map(action)
    : sections.map((group) => ({
        type: "submenu" as const,
        label: "",
        inline: true,
        items: group.map(action),
      }));
}

function Problem({
  message,
  onRetry,
  action,
}: {
  message: string;
  onRetry?: (() => void) | undefined;
  action?: { label: string; onPress: () => void } | undefined;
}) {
  const theme = useNativeTimelineTheme();
  return (
    <View style={{ alignItems: "center", gap: 14, marginTop: 56, paddingHorizontal: 32 }}>
      <Text
        style={{
          ...fontStyle(theme),
          fontSize: 14,
          color: theme.colors["fg-muted"],
          textAlign: "center",
        }}
      >
        {message}
      </Text>
      {onRetry ? <Button label="Try again" onPress={onRetry} /> : null}
      {action ? <Button label={action.label} onPress={action.onPress} /> : null}
    </View>
  );
}

/** How long after the page loads the file view has to say it is there (its code loads after). */
const FILE_VIEW_READY_GRACE_MS = 20_000;

/**
 * A Site, editor or HTML file: the web app's chromeless page, signed in from
 * the device session. With `onPageMissing`, the page must say it is there
 * (an HTML file's view); a server without it shows its not-found page, and
 * the viewer offers the file instead.
 */
function WebPageView({
  account,
  path,
  fallbackPath,
  from,
  onPageMissing,
}: {
  account: { id: string; baseUrl: string };
  path: string;
  fallbackPath: string;
  /** The chat the viewer was opened from, kept for a viewer this page opens. */
  from?: string | undefined;
  onPageMissing?: (() => void) | undefined;
}) {
  const theme = useNativeTimelineTheme();
  const [session, setSession] = useState<"pending" | "ready" | "failed">("pending");
  const [painted, setPainted] = useState(false);
  const [failedLoad, setFailedLoad] = useState(false);
  const readyTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const pageReady = useRef(false);
  const onPageMissingRef = useRef(onPageMissing);
  onPageMissingRef.current = onPageMissing;
  useEffect(() => () => clearTimeout(readyTimer.current), []);
  useEffect(() => {
    let active = true;
    void signInWebViews(account).then((ok) => active && setSession(ok ? "ready" : "failed"));
    return () => {
      active = false;
    };
  }, [account]);
  if (session === "failed" || failedLoad) {
    return (
      <Problem
        message="This can't open in the app right now."
        action={{
          label: "Open in browser",
          onPress: () => openOnWeb(account.baseUrl, fallbackPath),
        }}
      />
    );
  }
  return (
    <View style={{ flex: 1 }}>
      {session === "ready" ? (
        <WebView
          source={{ uri: hostedUrl(account.baseUrl, path) }}
          sharedCookiesEnabled
          thirdPartyCookiesEnabled
          allowsInlineMediaPlayback
          allowsBackForwardNavigationGestures={false}
          setSupportMultipleWindows={false}
          onShouldStartLoadWithRequest={(request) => {
            // A workspace page never loads inside the viewer: a chat opens on
            // the app's own screen, a Site or file in a viewer.
            const destination = viewerLinkDestination(account.baseUrl, request, from);
            if (destination?.kind === "viewer") {
              router.push(destination.path);
              return false;
            }
            if (destination) {
              openLinkFromApp(request.url);
              return false;
            }
            if (viewerKeepsNavigation(account.baseUrl, request)) return true;
            // Only web and mail links leave; a Site can't open other apps. A
            // link to another Opengeni server the app is signed in to opens in the app.
            if (/^https?:/iu.test(request.url)) openLinkFromApp(request.url);
            else if (/^mailto:/iu.test(request.url)) void Linking.openURL(request.url);
            return false;
          }}
          onLoadEnd={() => {
            // A file view shows once it says it is there, so an old server's
            // not-found page never flashes before the fallback.
            if (!onPageMissingRef.current) {
              setPainted(true);
              return;
            }
            if (pageReady.current || readyTimer.current) return;
            readyTimer.current = setTimeout(() => {
              if (!pageReady.current) onPageMissingRef.current?.();
            }, FILE_VIEW_READY_GRACE_MS);
          }}
          {...(onPageMissing
            ? {
                onMessage: (event: WebViewMessageEvent) => {
                  if (!isNativeFileViewReady(account.baseUrl, event.nativeEvent)) return;
                  pageReady.current = true;
                  clearTimeout(readyTimer.current);
                  setPainted(true);
                },
              }
            : {})}
          onError={() => setFailedLoad(true)}
          style={{ flex: 1, backgroundColor: theme.colors.bg, opacity: painted ? 1 : 0 }}
        />
      ) : null}
      {!painted ? (
        <View
          pointerEvents="none"
          style={{ position: "absolute", top: 0, left: 0, right: 0, alignItems: "center" }}
        >
          <ActivityIndicator style={{ marginTop: 48 }} color={theme.colors["fg-muted"]} />
        </View>
      ) : null}
    </View>
  );
}

function useDownloadUrl(workspaceId: string, item: ArtifactCatalogItem) {
  const { client } = useAccount();
  const [state, setState] = useState<{ url: string } | { failed: true } | null>(null);
  useEffect(() => {
    if (!item.file) {
      setState({ failed: true });
      return;
    }
    let active = true;
    void client
      .createRetainedArtifactDownloadUrl(workspaceId, item.file)
      .then((link) => active && setState({ url: link.url }))
      .catch(() => active && setState({ failed: true }));
    return () => {
      active = false;
    };
  }, [client, item.file, workspaceId]);
  return state;
}

/** An image, fitted to the screen and zoomable: the picture its card already showed. */
function ImageView({ workspaceId, item }: { workspaceId: string; item: ArtifactCatalogItem }) {
  const theme = useNativeTimelineTheme();
  const { client } = useAccount();
  const [box, setBox] = useState<{ width: number; height: number } | null>(null);
  const { file } = item;
  if (!file) return <Problem message="This image couldn't load." />;
  return (
    <View
      onLayout={({ nativeEvent: { layout } }) =>
        setBox({ width: layout.width, height: layout.height })
      }
      style={{ flex: 1 }}
    >
      {box ? (
        <NativeZoomableImage
          key={file.artifactId}
          image={{
            url: "",
            alt: item.title,
            id: pictureId(client, workspaceId, file.artifactId),
            link: async () =>
              (await client.createRetainedArtifactDownloadUrl(workspaceId, file)).url,
          }}
          width={box.width}
          height={box.height}
          color={theme.colors["fg-muted"]}
        />
      ) : null}
    </View>
  );
}

/**
 * Any other file: a passive type (PDF, text, media) is drawn in place on iOS,
 * without scripts and without leaving its own URL; markup and other types,
 * and every file on Android, open outside.
 */
function FileView({ workspaceId, item }: { workspaceId: string; item: ArtifactCatalogItem }) {
  const theme = useNativeTimelineTheme();
  const link = useDownloadUrl(workspaceId, item);
  if (!link)
    return <ActivityIndicator style={{ marginTop: 48 }} color={theme.colors["fg-muted"]} />;
  if ("failed" in link) return <Problem message="This file couldn't load." />;
  if (Platform.OS !== "ios" || !fileOpensInline(item.contentType))
    return (
      <Problem
        message={item.filename ?? item.title}
        action={{ label: "Open", onPress: () => void Linking.openURL(link.url) }}
      />
    );
  return (
    <WebView
      source={{ uri: link.url }}
      originWhitelist={["https://*"]}
      javaScriptEnabled={false}
      onShouldStartLoadWithRequest={(request) => request.url === link.url}
      style={{ flex: 1, backgroundColor: theme.colors.bg }}
    />
  );
}
