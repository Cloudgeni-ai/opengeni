import { DropdownMenu, DropdownMenuItem, Host, Text } from "@expo/ui/jetpack-compose";
import { useRef, useState } from "react";
import { Pressable, View, type GestureResponderEvent } from "react-native";
import type { MessageMenuAction, MessageMenuSurfaceProps } from "./message-menu-surface";
import { useNativeTimelineTheme } from "./theme";

function selectionModule() {
  return (
    globalThis as {
      expo?: {
        modules?: {
          OpenGeniTextSelection?: {
            selectMessageText?(targetId: string, x: number, y: number): Promise<boolean>;
          };
        };
      };
    }
  ).expo?.modules?.OpenGeniTextSelection;
}

export function hasMessageMenu(): boolean {
  return typeof selectionModule()?.selectMessageText === "function";
}

export function MessageMenuSurface(props: MessageMenuSurfaceProps) {
  const theme = useNativeTimelineTheme();
  const [openMenu, setOpenMenu] = useState(false);
  const position = useRef({ x: 12, y: 12 });
  function open(event: GestureResponderEvent) {
    position.current = { x: event.nativeEvent.pageX, y: event.nativeEvent.pageY };
    setOpenMenu(true);
  }
  function action(name: MessageMenuAction) {
    setOpenMenu(false);
    if (name === "select") {
      const { x, y } = position.current;
      // Let the menu's popup release window focus before entering selection.
      requestAnimationFrame(
        () => void selectionModule()?.selectMessageText?.(props.targetId, x, y),
      );
    }
    props.onAction(name);
  }
  return (
    <View testID={props.targetId} collapsable={false}>
      <Pressable accessible={false} focusable={false} onLongPress={open}>
        {props.children}
      </Pressable>
      {openMenu ? (
        <Host
          colorScheme={theme.scheme}
          seedColor={theme.colors.accent}
          style={{ position: "absolute", start: 0, top: "100%", width: 1, height: 1 }}
          pointerEvents="box-none"
        >
          <DropdownMenu expanded onDismissRequest={() => setOpenMenu(false)}>
            <DropdownMenu.Items>
              {(["copy", "select", "share"] as const).map((name) => (
                <DropdownMenuItem key={name} onClick={() => action(name)}>
                  <DropdownMenuItem.Text>
                    <Text>{props.labels[name]}</Text>
                  </DropdownMenuItem.Text>
                </DropdownMenuItem>
              ))}
            </DropdownMenu.Items>
          </DropdownMenu>
        </Host>
      ) : null}
    </View>
  );
}
