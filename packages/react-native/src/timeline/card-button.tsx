import { Pressable, type ViewStyle } from "react-native";
import { Icon, type NativeIconName } from "./icon";
import { CARD_CONTROL_MAX_FONT_SCALE, fontStyle, useNativeTimelineTheme } from "./theme";
import { WholeWordText } from "./whole-word-text";

/** A 48 pt button of the card. Two share a line; long labels wrap inside. */
export function CardButton(props: {
  label: string;
  onPress: () => void;
  icon?: NativeIconName | undefined;
  primary?: boolean | undefined;
  disabled?: boolean | undefined;
  style?: ViewStyle | undefined;
}) {
  const theme = useNativeTimelineTheme();
  const c = theme.colors;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.label}
      accessibilityState={{ disabled: Boolean(props.disabled) }}
      disabled={props.disabled}
      onPress={props.onPress}
      style={({ pressed }) => [
        {
          minHeight: 48,
          paddingHorizontal: 16,
          paddingVertical: 8,
          borderRadius: 12,
          borderWidth: 1,
          borderColor: props.primary && !props.disabled ? c["primary-border"] : c.border,
          backgroundColor: props.primary && !props.disabled ? c.primary : c["surface-1"],
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "center",
          gap: 8,
          opacity: pressed ? 0.8 : 1,
          transform: [{ scale: pressed ? 0.985 : 1 }],
        },
        props.style,
      ]}
    >
      {props.icon ? (
        <Icon
          name={props.icon}
          size={16}
          color={c["fg-muted"]}
          scaleWithText={CARD_CONTROL_MAX_FONT_SCALE}
        />
      ) : null}
      <WholeWordText
        maxFontSizeMultiplier={CARD_CONTROL_MAX_FONT_SCALE}
        style={{
          ...fontStyle(theme, 500),
          flexShrink: 1,
          fontSize: 15,
          lineHeight: 20,
          textAlign: "center",
          color: props.disabled ? c["fg-subtle"] : props.primary ? c["primary-fg"] : c.fg,
        }}
      >
        {props.label}
      </WholeWordText>
    </Pressable>
  );
}
