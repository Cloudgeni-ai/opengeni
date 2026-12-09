import { Button, Host, Menu, RNHostView, Section, Toggle } from "@expo/ui/swift-ui";
import { accessibilityLabel, disabled, menuOrder } from "@expo/ui/swift-ui/modifiers";
import type { ReactNode } from "react";
import type { ModelMenuAction, ModelPickerTriggerProps } from "./model-picker-trigger";
import { useNativeTimelineTheme } from "./theme";

export function hasSystemModelMenu(): boolean {
  return true;
}

function renderAction(
  action: ModelMenuAction,
  onAction: ModelPickerTriggerProps["onAction"],
): ReactNode {
  const key = action.id ?? action.title;
  const image = typeof action.image === "string" ? { systemImage: action.image } : {};
  if (action.subactions?.length) {
    const items = action.subactions.map((subaction) => renderAction(subaction, onAction));
    return action.displayInline ? (
      <Section key={key} title={action.title}>
        {items}
      </Section>
    ) : (
      <Menu key={key} label={action.title} {...image} modifiers={[menuOrder("fixed")]}>
        {items}
      </Menu>
    );
  }
  const modifiers = action.attributes?.disabled ? [disabled(true)] : [];
  const select = () => onAction(key);
  return action.state === "on" ? (
    <Toggle
      key={key}
      label={action.title}
      {...image}
      isOn
      onIsOnChange={select}
      modifiers={modifiers}
    />
  ) : (
    <Button key={key} label={action.title} {...image} onPress={select} modifiers={modifiers} />
  );
}

export function ModelPickerTrigger({
  actions,
  accessibilityLabel: label,
  children,
  onAction,
}: ModelPickerTriggerProps) {
  const { scheme } = useNativeTimelineTheme();
  return (
    <Host
      matchContents
      ignoreSafeArea="all"
      colorScheme={scheme}
      style={{ flexShrink: 1, minWidth: 0 }}
    >
      <Menu
        // Automatic order reverses a SwiftUI menu that opens upward.
        modifiers={[menuOrder("fixed"), accessibilityLabel(label)]}
        label={
          <RNHostView matchContents>
            <>{children}</>
          </RNHostView>
        }
      >
        {actions.map((action) => renderAction(action, onAction))}
      </Menu>
    </Host>
  );
}
