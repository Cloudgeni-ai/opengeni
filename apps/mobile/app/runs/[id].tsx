import { SessionRowList, fontStyle, useNativeTimelineTheme } from "@opengeni/react-native/timeline";
import type { ChatSession as Session } from "@opengeni/sdk";
import { Stack, router, useFocusEffect, useLocalSearchParams } from "expo-router";
import { useCallback, useEffect, useRef, useState } from "react";
import { ActivityIndicator, RefreshControl, ScrollView, Text } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useAccount } from "@/account";
import { runsQuery, withRunsPage } from "@/automation-runs";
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

  const read = useCallback(
    async (after: string | undefined) => {
      if (!id) return;
      setLoading(true);
      setFailed(false);
      try {
        const page = await client.listSessionPage(workspaceId, runsQuery(id, after));
        if (gone.current) return;
        setRuns((shown) => withRunsPage(after ? (shown ?? []) : [], page, id));
        cursorRef.current = page.nextCursor;
        setCursor(page.nextCursor);
      } catch {
        if (!gone.current) setFailed(true);
      } finally {
        if (!gone.current) setLoading(false);
      }
    },
    [client, workspaceId, id],
  );
  // Each time the page comes to the front, as the automation pages do: the
  // newest runs join what it lists, which keeps its place for Show more.
  const refresh = useCallback(async () => {
    if (!id) return;
    if (cursorRef.current === undefined) return read(undefined);
    try {
      const page = await client.listSessionPage(workspaceId, runsQuery(id, undefined));
      if (!gone.current) setRuns((shown) => withRunsPage(shown ?? [], page, id));
    } catch {
      // The runs listed stay; the next visit or pull reads again.
    }
  }, [client, workspaceId, id, read]);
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
            onPress={() => void read(cursor)}
          />
        ) : null}
      </ScrollView>
    </>
  );
}
