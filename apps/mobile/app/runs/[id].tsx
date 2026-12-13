import { SessionRowList, fontStyle, useNativeTimelineTheme } from "@opengeni/react-native/timeline";
import type { ChatSession as Session, SessionListPageOptions } from "@opengeni/sdk";
import { Stack, router, useFocusEffect, useLocalSearchParams } from "expo-router";
import { useCallback, useEffect, useRef, useState } from "react";
import { ActivityIndicator, RefreshControl, ScrollView, Text } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useAccount } from "@/account";
import { readMoreRuns, readRunsWindow, runsQuery, withRunsPage } from "@/automation-runs";
import { WorkspaceGate } from "@/meetings";
import { ShowMoreRow } from "@/show-more-row";
import { AppThemeProvider } from "@/theme";

export default function RunsScreen() {
  return (
    <AppThemeProvider>
      <WorkspaceGate title="Runs" message="Choose a workspace to see its automations.">
        {(workspaceId) => <Runs workspaceId={workspaceId} />}
      </WorkspaceGate>
    </AppThemeProvider>
  );
}

/* Every run of one automation, newest first, as the rows of the chats menu:
   what an automation's row there stands for. Each opens its chat. */
function Runs({ workspaceId }: { workspaceId: string }) {
  const theme = useNativeTimelineTheme();
  const c = theme.colors;
  const insets = useSafeAreaInsets();
  const { id, title } = useLocalSearchParams<{ id: string; title?: string }>();
  const { client, models } = useAccount();
  const [runs, setRuns] = useState<Session[] | null>(null);
  // undefined: nothing read yet; null: every run is listed.
  const [cursor, setCursor] = useState<string | null | undefined>(undefined);
  const cursorRef = useRef<string | null | undefined>(undefined);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const [pulling, setPulling] = useState(false);
  const gone = useRef(false);
  useEffect(
    () => () => {
      gone.current = true;
    },
    [],
  );

  const runsRef = useRef<Session[] | null>(null);
  // Unpinned runs read so far: what a refresh reads again. Pins come on top.
  const readRef = useRef(0);
  // Show more reached the end but couldn't check it: Retry checks it again.
  const endUnchecked = useRef(false);
  const show = useCallback((next: Session[], nextCursor: string | null, read: number) => {
    runsRef.current = next;
    cursorRef.current = nextCursor;
    readRef.current = read;
    endUnchecked.current = false;
    setRuns(next);
    setCursor(nextCursor);
  }, []);
  // Reads run one at a time, so a refresh and Show more never undo each other.
  const queue = useRef<Promise<void>>(Promise.resolve());
  const serially = useCallback((read: () => Promise<void>) => {
    const next = queue.current.then(read);
    queue.current = next.catch(() => {});
    return next;
  }, []);
  const list = useCallback(
    (options: SessionListPageOptions) => client.listSessionPage(workspaceId, options),
    [client, workspaceId],
  );

  /** The next runs, or the first ones before anything was read. Run serially. */
  const readNext = useCallback(async () => {
    const after = cursorRef.current;
    if (!id || after === null) return;
    setLoading(true);
    setFailed(false);
    try {
      if (!after) {
        const page = await list(runsQuery(id, undefined));
        if (gone.current) return;
        show(withRunsPage([], page, id), page.nextCursor, page.sessions.length);
        return;
      }
      if (endUnchecked.current) {
        const window = await readRunsWindow(list, id, readRef.current);
        if (gone.current) return;
        show(withRunsPage([], window, id), window.nextCursor, window.sessions.length);
        return;
      }
      const more = await readMoreRuns(list, id, after, readRef.current);
      if (gone.current) return;
      if (more.kind === "window") {
        show(withRunsPage([], more.window, id), more.window.nextCursor, more.read);
      } else if (more.kind === "page") {
        show(withRunsPage(runsRef.current ?? [], more.page, id), more.page.nextCursor, more.read);
      } else {
        // The end couldn't be checked: Retry reads it again.
        show(withRunsPage(runsRef.current ?? [], more.page, id), after, more.read);
        endUnchecked.current = true;
        setFailed(true);
      }
    } catch {
      if (!gone.current) setFailed(true);
    } finally {
      if (!gone.current) setLoading(false);
    }
  }, [id, list, show]);
  const showMore = useCallback(() => serially(readNext), [readNext, serially]);
  // Each time the page comes to the front, as the automation pages do, it
  // reads again as many runs as it has read: new runs join, gone ones leave,
  // and Show more continues after the last one read. Before anything was
  // read, it makes the first read.
  const refresh = useCallback(
    () =>
      serially(async () => {
        if (!id) return;
        if (cursorRef.current === undefined) return readNext();
        try {
          const read = await readRunsWindow(list, id, readRef.current);
          if (gone.current) return;
          show(withRunsPage([], read, id), read.nextCursor, read.sessions.length);
          setFailed(false);
        } catch {
          // The runs listed stay; the next visit or pull reads again.
        }
      }),
    [id, list, readNext, serially, show],
  );
  useFocusEffect(
    useCallback(() => {
      void refresh();
    }, [refresh]),
  );

  const what = title ? `runs of ${title}` : "runs";
  return (
    <>
      <Stack.Screen
        options={{
          title: title || "Runs",
          headerStyle: { backgroundColor: c.bg },
          headerTintColor: c.fg,
          headerShadowVisible: false,
        }}
      />
      <ScrollView
        style={{ flex: 1, backgroundColor: c.bg }}
        contentContainerStyle={{ paddingHorizontal: 12, paddingBottom: insets.bottom + 24 }}
        refreshControl={
          <RefreshControl
            refreshing={pulling}
            onRefresh={() => {
              setPulling(true);
              void refresh().finally(() => {
                if (!gone.current) setPulling(false);
              });
            }}
          />
        }
      >
        {runs === null && loading ? (
          <ActivityIndicator style={{ marginTop: 32 }} color={c["fg-muted"]} />
        ) : runs !== null && runs.length === 0 && cursor === null ? (
          <Text
            style={{
              ...fontStyle(theme),
              fontSize: 13,
              color: c["fg-muted"],
              textAlign: "center",
              marginTop: 32,
            }}
          >
            No runs.
          </Text>
        ) : (
          <SessionRowList
            sessions={runs ?? []}
            models={models}
            avatarClient={client}
            onOpen={(sessionId) => router.push(`/session/${sessionId}`)}
          />
        )}
        {cursor !== null && (runs !== null || failed) ? (
          <ShowMoreRow
            what={what}
            reveal={undefined}
            loading={loading}
            failed={failed}
            onPress={() => void showMore()}
          />
        ) : null}
      </ScrollView>
    </>
  );
}
