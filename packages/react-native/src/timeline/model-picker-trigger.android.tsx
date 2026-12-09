import { MenuView, type MenuComponentRef } from "@expo/ui/community/menu";
import { useRef } from "react";
import { View } from "react-native";
import type { ModelPickerTriggerProps } from "./model-picker-trigger";
import { useNativeTimelineTheme } from "./theme";

export function hasSystemModelMenu(): boolean {
  return true;
}

export function ModelPickerTrigger({
  actions,
  accessibilityLabel,
  children,
  onAction,
}: ModelPickerTriggerProps) {
  const { scheme } = useNativeTimelineTheme();
  const menu = useRef<MenuComponentRef>(null);
  const labelled = actions.map((action) =>
    action.displayInline && action.subactions?.length
      ? {
          ...action,
          subactions: [
            { id: `${action.id}:label`, title: action.title, attributes: { disabled: true } },
            ...action.subactions,
          ],
        }
      : action,
  );
  return (
    <MenuView
      ref={menu}
      actions={labelled}
      colorScheme={scheme}
      style={{ flexShrink: 1, minWidth: 0 }}
      onPressAction={({ nativeEvent }) => onAction(nativeEvent.event)}
    >
      <View
        accessible
        accessibilityRole="button"
        accessibilityLabel={accessibilityLabel}
        accessibilityActions={[{ name: "activate" }]}
        onAccessibilityAction={({ nativeEvent }) => {
          if (nativeEvent.actionName === "activate") menu.current?.show();
        }}
      >
        {children}
      </View>
    </MenuView>
  );
}
