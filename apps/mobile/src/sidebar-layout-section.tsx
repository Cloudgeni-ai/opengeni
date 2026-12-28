import { SIDEBAR_ITEM_ICONS } from "@opengeni/contracts/sidebar-layout";
import {
  BAR_MAX_FONT_SCALE,
  fontStyle,
  Icon,
  type NativeIconName,
  SessionAvatar,
  type SessionAvatarClient,
  useNativeTimelineTheme,
} from "@opengeni/react-native/timeline";
import { useEffect, useState } from "react";
import { Image, Linking, Pressable, Text, View } from "react-native";
import {
  appRowBadge,
  loadSidebarLinkIcon,
  type SidebarLinkIconClient,
  type SidebarMenuRow,
  type SidebarMenuSection,
} from "@/sidebar-layout";

type SectionClient = SessionAvatarClient & SidebarLinkIconClient;

// Every sidebar item icon is drawn natively (scripts/generate-native-icons.ts).
SIDEBAR_ITEM_ICONS satisfies readonly NativeIconName[];

/*
 * The workspace's sidebar links in the side menu, as the web rail shows them
 * above the chats: apps (optionally at one of their pages), outside links
 * (opened in the browser, marked with an arrow), agents (with their avatar,
 * opened on the web) and live lists of apps.
 */
export function SidebarLayoutSection(props: {
  sections: readonly SidebarMenuSection[];
  workspaceId: string;
  client?: SectionClient | null;
  /** The person's app badges by app id. */
  appBadges?: ReadonlyMap<string, { count: number; dot: boolean; muted: boolean }> | undefined;
  onOpenApp: (row: Extract<SidebarMenuRow, { kind: "app" }>) => void;
  onOpenAgent: (row: Extract<SidebarMenuRow, { kind: "agent" }>) => void;
}) {
  if (!props.sections.length) return null;
  return (
    <View accessibilityLabel="Workspace links">
      {props.sections.map((section) => (
        <View key={section.key} style={{ marginTop: section.heading ? 20 : 0 }}>
          {section.heading ? <Heading label={section.heading} icon={section.icon} /> : null}
          {section.rows.map((row) => (
            <Row
              key={row.key}
              row={row}
              workspaceId={props.workspaceId}
              client={props.client}
              badge={row.kind === "app" ? props.appBadges?.get(row.appId) : undefined}
              onPress={() => {
                if (row.kind === "app") props.onOpenApp(row);
                else if (row.kind === "agent") props.onOpenAgent(row);
                else void Linking.openURL(row.url).catch(() => undefined);
              }}
            />
          ))}
        </View>
      ))}
    </View>
  );
}

function Heading({ label, icon }: { label: string; icon?: NativeIconName | undefined }) {
  const theme = useNativeTimelineTheme();
  const text = (
    <Text
      accessibilityRole="header"
      numberOfLines={1}
      style={{
        ...fontStyle(theme, 600),
        fontSize: 13,
        lineHeight: 18,
        color: theme.colors.fg,
        paddingHorizontal: icon ? 0 : 8,
        flexShrink: 1,
        marginBottom: icon ? 0 : 4,
      }}
    >
      {label}
    </Text>
  );
  if (!icon) return text;
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 6,
        paddingHorizontal: 8,
        marginBottom: 4,
      }}
    >
      <Icon name={icon} size={14} color={theme.colors["fg-muted"]} />
      {text}
    </View>
  );
}

function Row({
  row,
  workspaceId,
  client,
  badge,
  onPress,
}: {
  row: SidebarMenuRow;
  workspaceId: string;
  client?: SectionClient | null | undefined;
  badge?: { count: number; dot: boolean; muted: boolean } | undefined;
  onPress: () => void;
}) {
  const theme = useNativeTimelineTheme();
  const c = theme.colors;
  const external = row.kind === "link" || row.kind === "agent";
  const shown = appRowBadge(badge);
  return (
    <Pressable
      accessibilityRole={external ? "link" : "button"}
      accessibilityLabel={
        shown.count
          ? `${row.label}, ${shown.count} waiting`
          : shown.dot
            ? `${row.label}, new changes`
            : row.label
      }
      accessibilityHint={external ? "Opens in the browser" : undefined}
      onPress={onPress}
      style={({ pressed }) => ({
        flexDirection: "row",
        alignItems: "center",
        gap: 10,
        minHeight: 44,
        paddingVertical: 8,
        paddingHorizontal: 8,
        borderRadius: theme.radius.md,
        backgroundColor: pressed ? c.hover : "transparent",
      })}
    >
      {row.kind === "agent" ? (
        <SessionAvatar
          avatar={row.avatar}
          name={row.label}
          workspaceId={workspaceId}
          seed={row.agentId}
          size="xs"
          client={client}
        />
      ) : row.kind === "app" && !row.icon && row.avatar ? (
        <SessionAvatar
          avatar={row.avatar}
          name={row.label}
          workspaceId={workspaceId}
          seed={row.appId}
          size="xs"
          client={client}
        />
      ) : row.kind === "link" && !row.icon ? (
        <SiteIcon url={row.url} workspaceId={workspaceId} client={client} color={c["fg-muted"]} />
      ) : (
        <Icon
          name={row.icon ?? (row.kind === "link" ? "arrow-up-right" : "app-window")}
          size={16}
          color={c["fg-muted"]}
        />
      )}
      <Text
        numberOfLines={1}
        style={{ ...fontStyle(theme, 500), flex: 1, fontSize: 15, color: c.fg }}
      >
        {row.label}
      </Text>
      {shown.count ? (
        // The tab bar's Inbox badge, beside the row's name.
        <View
          style={{
            minWidth: 20,
            height: 20,
            paddingHorizontal: 6,
            borderRadius: 10,
            alignItems: "center",
            justifyContent: "center",
            backgroundColor: c["status-waiting"],
          }}
        >
          <Text
            maxFontSizeMultiplier={BAR_MAX_FONT_SCALE}
            style={{ ...fontStyle(theme, 600), fontSize: 12, lineHeight: 14, color: "#fff" }}
          >
            {shown.count}
          </Text>
        </View>
      ) : shown.dot ? (
        <View
          style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: c["status-waiting"] }}
        />
      ) : null}
    </Pressable>
  );
}

/** An outside link's site icon, or the arrow while it loads and when there is none. */
function SiteIcon({
  url,
  workspaceId,
  client,
  color,
}: {
  url: string;
  workspaceId: string;
  client?: SectionClient | null | undefined;
  color: string;
}) {
  const [icon, setIcon] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let active = true;
    setFailed(false);
    void loadSidebarLinkIcon(client, workspaceId, url).then((found) => {
      if (active) setIcon(found);
    });
    return () => {
      active = false;
    };
  }, [client, workspaceId, url]);
  if (!icon || failed) return <Icon name="arrow-up-right" size={16} color={color} />;
  return (
    <Image
      source={{ uri: icon }}
      accessibilityIgnoresInvertColors
      style={{ width: 16, height: 16, borderRadius: 3 }}
      onError={() => setFailed(true)}
    />
  );
}
