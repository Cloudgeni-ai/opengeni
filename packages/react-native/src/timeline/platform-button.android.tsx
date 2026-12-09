import {
  Button,
  CircularProgressIndicator,
  FilledIconButton,
  FilledTonalIconButton,
  Host,
  OutlinedButton,
  RNHostView,
  Row,
  Text,
  TextButton,
  useMaterialColors,
} from "@expo/ui/jetpack-compose";
import { defaultMinSize, fillMaxWidth, size } from "@expo/ui/jetpack-compose/modifiers";
import { View } from "react-native";
import { Icon } from "./icon";
import type { PlatformButtonProps } from "./platform-button";
import { useNativeTimelineTheme } from "./theme";

function ButtonContent(props: PlatformButtonProps) {
  const colors = useMaterialColors();
  const theme = useNativeTimelineTheme();
  const target = props.target;
  const enabled = !props.disabled && !props.busy && Boolean(props.onPress);
  const color = !enabled
    ? theme.colors["fg-muted"]
    : props.appearance === "danger"
      ? colors.onError
      : props.appearance === "primary"
        ? colors.onPrimary
        : target
          ? colors.onSecondaryContainer
          : colors.primary;
  const icon = props.busy ? (
    <CircularProgressIndicator modifiers={[size(16, 16)]} color={color} />
  ) : props.icon ? (
    <RNHostView matchContents>
      <View accessibilityLabel={target ? (props.accessibilityLabel ?? props.label) : undefined}>
        <Icon name={props.icon} size={props.iconSize ?? 16} color={color} />
      </View>
    </RNHostView>
  ) : null;
  if (target) {
    const IconButton = props.appearance === "primary" ? FilledIconButton : FilledTonalIconButton;
    return (
      <IconButton
        {...(props.onPress ? { onClick: props.onPress } : {})}
        enabled={enabled}
        modifiers={[size(target, target)]}
      >
        {icon}
      </IconButton>
    );
  }
  const Action =
    props.appearance === "quiet"
      ? TextButton
      : props.appearance === "secondary" || props.appearance === "tonal"
        ? OutlinedButton
        : Button;
  return (
    <Action
      enabled={enabled}
      {...(props.onPress ? { onClick: props.onPress } : {})}
      {...(props.appearance === "danger"
        ? { colors: { containerColor: colors.error, contentColor: colors.onError } }
        : {})}
      modifiers={[defaultMinSize({ minHeight: 48 }), ...(props.stretch ? [fillMaxWidth()] : [])]}
    >
      <Row horizontalArrangement={{ spacedBy: 6 }} verticalAlignment="center">
        {icon}
        <Text>{props.label}</Text>
      </Row>
    </Action>
  );
}

export function PlatformButton(props: PlatformButtonProps) {
  const { scheme, colors } = useNativeTimelineTheme();
  return (
    <Host
      matchContents={props.target || props.stretch ? { vertical: true } : true}
      style={[
        props.style,
        props.target ? { width: props.target, height: props.target } : undefined,
      ]}
      ignoreSafeAreaKeyboardInsets
      colorScheme={scheme}
      seedColor={colors.accent}
    >
      <ButtonContent {...props} />
    </Host>
  );
}
