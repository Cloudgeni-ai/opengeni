import {
  DropdownMenu,
  DropdownMenuItem,
  HorizontalDivider,
  Host,
  RNHostView,
  Text,
} from "@expo/ui/jetpack-compose";
import { Fragment, useState } from "react";
import { Pressable, View } from "react-native";
import type { ModelMenuAction, ModelPickerTriggerProps } from "./model-picker-trigger";
import { useNativeTimelineTheme } from "./theme";

export function hasSystemModelMenu(): boolean {
  return true;
}

type Choose = ModelPickerTriggerProps["onAction"];

function MenuItems({ actions, choose }: { actions: ModelMenuAction[]; choose: Choose }) {
  return actions.map((action, index) => {
    if (!action.displayInline || !action.subactions?.length) {
      return <MenuItem key={action.id} action={action} choose={choose} />;
    }
    // The community MenuView always draws both dividers for an inline section.
    // Compose only the boundaries with neighboring content instead.
    const next = actions[index + 1];
    return (
      <Fragment key={action.id}>
        {index > 0 ? <HorizontalDivider /> : null}
        <DropdownMenuItem enabled={false}>
          <DropdownMenuItem.Text>
            <Text>{action.title}</Text>
          </DropdownMenuItem.Text>
        </DropdownMenuItem>
        <MenuItems actions={action.subactions} choose={choose} />
        {next && !(next.displayInline && next.subactions?.length) ? <HorizontalDivider /> : null}
      </Fragment>
    );
  });
}

function MenuItem({ action, choose }: { action: ModelMenuAction; choose: Choose }) {
  const [expanded, setExpanded] = useState(false);
  const subactions = action.subactions?.length ? action.subactions : null;
  const item = (
    <DropdownMenuItem
      enabled={!action.attributes?.disabled}
      onClick={subactions ? () => setExpanded(true) : () => choose(action.id ?? action.title)}
    >
      <DropdownMenuItem.Text>
        <Text>{action.title}</Text>
      </DropdownMenuItem.Text>
      {action.state === "on" ? (
        <DropdownMenuItem.TrailingIcon>
          <Text>✓</Text>
        </DropdownMenuItem.TrailingIcon>
      ) : null}
    </DropdownMenuItem>
  );
  return subactions ? (
    <DropdownMenu expanded={expanded} onDismissRequest={() => setExpanded(false)}>
      <DropdownMenu.Trigger>{item}</DropdownMenu.Trigger>
      <DropdownMenu.Items>
        <MenuItems
          actions={subactions}
          choose={(id) => {
            setExpanded(false);
            choose(id);
          }}
        />
      </DropdownMenu.Items>
    </DropdownMenu>
  ) : (
    item
  );
}

export function ModelPickerTrigger({
  actions,
  accessibilityLabel,
  children,
  onAction,
}: ModelPickerTriggerProps) {
  const { scheme } = useNativeTimelineTheme();
  const [expanded, setExpanded] = useState(false);
  return (
    <View style={{ flexShrink: 1, minWidth: 0 }}>
      <Host colorScheme={scheme} matchContents>
        <DropdownMenu expanded={expanded} onDismissRequest={() => setExpanded(false)}>
          <DropdownMenu.Trigger>
            <RNHostView matchContents>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={accessibilityLabel}
                accessibilityState={{ expanded }}
                android_disableSound
                onPress={() => setExpanded(true)}
              >
                {children}
              </Pressable>
            </RNHostView>
          </DropdownMenu.Trigger>
          <DropdownMenu.Items>
            <MenuItems
              actions={actions}
              choose={(id) => {
                setExpanded(false);
                onAction(id);
              }}
            />
          </DropdownMenu.Items>
        </DropdownMenu>
      </Host>
    </View>
  );
}
