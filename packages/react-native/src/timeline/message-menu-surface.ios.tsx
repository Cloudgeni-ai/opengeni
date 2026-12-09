import { requireNativeViewManager } from "expo-modules-core";
import type { ViewProps } from "react-native";
import type { MessageMenuAction, MessageMenuSurfaceProps } from "./message-menu-surface";

const NativeMenu = requireNativeViewManager<
  ViewProps & {
    labels: Record<MessageMenuAction, string>;
    onAction(event: { nativeEvent: { action: MessageMenuAction } }): void;
  }
>("OpenGeniTextSelection", "OpenGeniMessageMenuView");

export function hasMessageMenu(): boolean {
  return (
    typeof (
      globalThis as {
        expo?: { modules?: { OpenGeniTextSelection?: { messageMenuVersion?: number } } };
      }
    ).expo?.modules?.OpenGeniTextSelection?.messageMenuVersion === "number"
  );
}

export function MessageMenuSurface(props: MessageMenuSurfaceProps) {
  return (
    <NativeMenu
      labels={props.labels}
      collapsable={false}
      style={{ alignSelf: "stretch" }}
      onAction={({ nativeEvent }) => props.onAction(nativeEvent.action)}
    >
      {props.children}
    </NativeMenu>
  );
}
