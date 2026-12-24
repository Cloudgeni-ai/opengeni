import { useOpenGeniText } from "@opengeni/react/messages";
import {
  fontStyle,
  Icon,
  subscriptionAccountChoiceView,
  useNativeTimelineTheme,
  useSubscriptionAccountChoice,
  type SubscriptionAccountChoiceOptions,
} from "@opengeni/react-native/timeline";
import * as Haptics from "expo-haptics";
import { Text, View } from "react-native";
import { NativeMenu, type MenuAction } from "@/native-menu";

const AUTOMATIC_ACTION = "opengeni.account.automatic";
const ACCOUNT_ACTION_PREFIX = "opengeni.account:";

/**
 * The chat's subscription account at the foot of the model sheet, as the web
 * header's account menu offers it: a quiet "Account" row whose value opens the
 * system menu with Automatic and each account with what it has left. Shown
 * only when there is something to switch (two or more accounts, or a chosen
 * one), so nobody else ever sees it. Mounted with the sheet, so it reads only
 * while the sheet is open.
 */
export function SubscriptionAccountRow(props: SubscriptionAccountChoiceOptions) {
  const t = useOpenGeniText();
  const theme = useNativeTimelineTheme();
  const c = theme.colors;
  const { state, choose } = useSubscriptionAccountChoice(props);
  const view = subscriptionAccountChoiceView(state, t);
  if (!view) return null;
  const text = { ...fontStyle(theme), fontSize: 13 };
  const actions: MenuAction[] = [
    {
      id: "opengeni.account.choices",
      title: view.title,
      displayInline: true,
      subactions: view.options.map((option) => ({
        id: option.id === null ? AUTOMATIC_ACTION : `${ACCOUNT_ACTION_PREFIX}${option.id}`,
        title: option.title,
        state: option.checked ? "on" : "off",
        ...(option.disabled ? { attributes: { disabled: true } } : {}),
      })),
    },
  ];
  const note = view.error ?? view.receipt;
  return (
    <View
      style={{
        marginTop: 12,
        paddingHorizontal: 20,
        borderTopWidth: 1,
        borderTopColor: c.border,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", minHeight: 44, gap: 12 }}>
        <Text style={{ ...text, color: c["fg-subtle"] }}>{view.label}</Text>
        <View style={{ flex: 1 }} />
        <NativeMenu
          actions={actions}
          onPressAction={({ nativeEvent }) => {
            const event = nativeEvent.event;
            if (event === AUTOMATIC_ACTION) choose(null);
            else if (event.startsWith(ACCOUNT_ACTION_PREFIX))
              choose(event.slice(ACCOUNT_ACTION_PREFIX.length));
            else return;
            void Haptics.selectionAsync().catch(() => undefined);
          }}
        >
          <View
            accessibilityRole="button"
            accessibilityLabel={`${view.label}, ${view.value}`}
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: 4,
              minHeight: 44,
              opacity: view.choosing ? 0.5 : 1,
            }}
          >
            <Text
              numberOfLines={1}
              style={{
                ...text,
                maxWidth: 240,
                color: view.attention ? c["status-waiting"] : c["fg-muted"],
              }}
            >
              {view.value}
            </Text>
            <Icon scaleWithText name="chevrons-up-down" size={13} color={c["fg-subtle"]} />
          </View>
        </NativeMenu>
      </View>
      {note ? (
        <Text
          accessibilityRole={view.error ? "alert" : undefined}
          style={{
            ...text,
            fontSize: 12,
            paddingBottom: 6,
            color: view.error ? c["status-failed"] : c["fg-subtle"],
          }}
        >
          {note}
        </Text>
      ) : null}
    </View>
  );
}
