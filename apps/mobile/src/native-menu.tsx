import {
  MenuView,
  type MenuAction,
  type MenuComponentProps,
  type MenuComponentRef,
} from "@expo/ui/community/menu";
import type { ReactNode, Ref } from "react";
import { useColorScheme } from "react-native";

export type { MenuAction, MenuComponentRef } from "@expo/ui/community/menu";

/** A native menu (a Material dropdown on Android) that follows the app's appearance. */
export function NativeMenu(props: {
  actions: MenuAction[];
  onPressAction?: MenuComponentProps["onPressAction"];
  /** Fires as the menu opens (Android; SwiftUI menus have no open hook). */
  onOpenMenu?: () => void;
  /** `show()` opens the menu, for a trigger of the host's own. */
  ref?: Ref<MenuComponentRef>;
  children: ReactNode;
}) {
  const scheme = useColorScheme();
  return (
    <MenuView
      ref={props.ref}
      actions={props.actions}
      colorScheme={scheme}
      onPressAction={props.onPressAction}
      {...(props.onOpenMenu ? { onOpenMenu: props.onOpenMenu } : {})}
    >
      {props.children}
    </MenuView>
  );
}
