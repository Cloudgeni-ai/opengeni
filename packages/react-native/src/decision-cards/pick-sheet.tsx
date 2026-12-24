// A short list to pick one from, in a sheet from the bottom.
import { Pressable, Text, View } from "react-native";
import { Icon } from "../timeline/icon";
import { BottomSheet, BottomSheetScrollView } from "../timeline/sheet";
import { fontStyle, useNativeTimelineTheme } from "../timeline/theme";

export type PickSheetOption<Value> = {
  value: Value;
  label: string;
  /** At the line's end, such as how many wait there. */
  detail: string;
};

export function PickSheet<Value extends string | number | null>(props: {
  open: boolean;
  title: string;
  /** Under the title. */
  note?: string | null | undefined;
  value: Value;
  options: readonly PickSheetOption<Value>[];
  onPick: (value: Value) => void;
  onClose: () => void;
}) {
  const theme = useNativeTimelineTheme();
  const c = theme.colors;
  return (
    <BottomSheet open={props.open} onClose={props.onClose} accessibilityLabel={props.title}>
      <BottomSheetScrollView
        contentContainerStyle={{ paddingHorizontal: 12, paddingTop: 4, paddingBottom: 20 }}
      >
        <View style={{ gap: 2, paddingHorizontal: 8, paddingBottom: 8 }}>
          <Text
            accessibilityRole="header"
            style={{ ...fontStyle(theme, 600), fontSize: 16, lineHeight: 24, color: c.fg }}
          >
            {props.title}
          </Text>
          {props.note ? (
            <Text
              style={{
                ...fontStyle(theme),
                fontSize: 13,
                lineHeight: 18,
                color: c["fg-muted"],
              }}
            >
              {props.note}
            </Text>
          ) : null}
        </View>
        <View accessibilityRole="radiogroup">
          {props.options.map(({ detail, label, value }) => {
            const on = value === props.value;
            return (
              <Pressable
                key={String(value)}
                accessibilityRole="radio"
                accessibilityState={{ checked: on }}
                accessibilityLabel={`${label}, ${detail}`}
                onPress={() => {
                  props.onClose();
                  if (!on) props.onPick(value);
                }}
                style={({ pressed }) => ({
                  minHeight: 48,
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 10,
                  paddingHorizontal: 8,
                  paddingVertical: 8,
                  borderRadius: 10,
                  backgroundColor: pressed ? c["surface-2"] : "transparent",
                })}
              >
                <View style={{ width: 20 }}>
                  {on ? <Icon name="check" size={18} color={c.fg} /> : null}
                </View>
                <Text
                  style={{
                    ...fontStyle(theme, on ? 500 : 400),
                    flex: 1,
                    fontSize: 15,
                    lineHeight: 20,
                    color: c.fg,
                  }}
                >
                  {label}
                </Text>
                <Text
                  style={{
                    ...fontStyle(theme),
                    fontSize: 15,
                    lineHeight: 20,
                    fontVariant: ["tabular-nums"],
                    color: c["fg-muted"],
                  }}
                >
                  {detail}
                </Text>
              </Pressable>
            );
          })}
        </View>
      </BottomSheetScrollView>
    </BottomSheet>
  );
}
