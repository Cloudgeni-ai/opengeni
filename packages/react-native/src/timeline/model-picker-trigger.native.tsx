import { MenuView } from "@expo/ui/community/menu";
import type { ModelPickerTriggerProps } from "./model-picker-trigger";
import { useNativeTimelineTheme } from "./theme";

export function hasSystemModelMenu(): boolean {
  return true;
}

/** Expo hosts the label in the system Menu on iOS and an M3 DropdownMenu on Android. */
export function ModelPickerTrigger({ actions, children, onAction }: ModelPickerTriggerProps) {
  const { scheme } = useNativeTimelineTheme();
  return (
    <MenuView
      actions={actions}
      colorScheme={scheme}
      style={{ flexShrink: 1, minWidth: 0 }}
      onPressAction={({ nativeEvent }) => onAction(nativeEvent.event)}
    >
      {children}
    </MenuView>
  );
}
