import type { MenuAction } from "@expo/ui/community/menu";
import type { ReactNode } from "react";

export type ModelMenuAction = MenuAction;

export type ModelPickerTriggerProps = {
  accessibilityLabel: string;
  actions: ModelMenuAction[];
  onAction: (id: string) => void;
  children: ReactNode;
};

export function hasSystemModelMenu(): boolean {
  return false;
}

export function ModelPickerTrigger({ children }: ModelPickerTriggerProps) {
  return <>{children}</>;
}
