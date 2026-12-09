import { Button, HStack, Host, Image, ProgressView, RNHostView, Text } from "@expo/ui/swift-ui";
import {
  accessibilityLabel,
  buttonBorderShape,
  buttonStyle,
  controlSize,
  disabled,
  font,
  frame,
  tint,
} from "@expo/ui/swift-ui/modifiers";
import type { ComponentProps } from "react";
import { useLiquidGlass } from "./liquid-glass";
import { Icon, type NativeIconName } from "./icon";
import type { PlatformButtonProps } from "./platform-button";
import { useNativeTimelineTheme } from "./theme";

type SymbolName = NonNullable<ComponentProps<typeof Image>["systemName"]>;
const symbols: Partial<Record<NativeIconName, SymbolName>> = {
  "arrow-up": "arrow.up",
  camera: "camera",
  check: "checkmark",
  "audio-lines": "waveform",
  mic: "mic",
  pause: "pause.fill",
  play: "play.fill",
  plus: "plus",
  send: "paperplane",
  x: "xmark",
};

export function PlatformButton(props: PlatformButtonProps) {
  const { colors, iosControlTint, scheme } = useNativeTimelineTheme();
  const glass = useLiquidGlass();
  const icon = props.icon && symbols[props.icon];
  const primary = props.appearance === "primary" || props.appearance === "danger";
  const style = primary
    ? glass
      ? "glassProminent"
      : "borderedProminent"
    : props.appearance === "quiet"
      ? "borderless"
      : props.target && glass
        ? "glass"
        : "bordered";
  const color =
    props.appearance === "danger" ? colors["danger-fill"] : primary ? iosControlTint : colors.fg;
  const target = props.target;
  return (
    <Host
      matchContents={target || props.stretch ? { vertical: true } : true}
      colorScheme={scheme}
      {...(color === undefined ? {} : { seedColor: color })}
      ignoreSafeArea="all"
      style={[props.style, target ? { width: target, height: target } : undefined]}
    >
      <Button
        {...(props.appearance === "danger" ? { role: "destructive" } : {})}
        {...(props.onPress ? { onPress: props.onPress } : {})}
        modifiers={[
          buttonStyle(style),
          buttonBorderShape(target ? "circle" : "capsule"),
          controlSize(target ? "regular" : "large"),
          ...(color === undefined ? [] : [tint(color)]),
          disabled(Boolean(props.disabled || props.busy || !props.onPress)),
          accessibilityLabel(props.accessibilityLabel ?? props.label),
        ]}
      >
        <HStack
          spacing={6}
          modifiers={[
            target
              ? frame({ width: target - 10, height: target - 10 })
              : frame({ minHeight: 26, ...(props.stretch ? { maxWidth: Infinity } : {}) }),
          ]}
        >
          {props.busy ? (
            <ProgressView />
          ) : icon ? (
            <Image systemName={icon} size={props.iconSize ?? 16} />
          ) : props.icon ? (
            <RNHostView matchContents>
              <Icon name={props.icon} size={props.iconSize ?? 16} color={color ?? colors.fg} />
            </RNHostView>
          ) : null}
          {!target ? (
            <Text modifiers={[font({ textStyle: "subheadline", weight: "semibold" })]}>
              {props.label}
            </Text>
          ) : null}
        </HStack>
      </Button>
    </Host>
  );
}
