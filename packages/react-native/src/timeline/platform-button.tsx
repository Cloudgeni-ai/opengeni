import type { ReactNode } from "react";
import type { ViewStyle } from "react-native";
import type { NativeIconName } from "./icon";

export interface PlatformButtonProps {
  label: string;
  accessibilityLabel?: string | undefined;
  icon?: NativeIconName | undefined;
  iconSize?: number | undefined;
  /** Round icon button, including its full touch target. */
  target?: number | undefined;
  appearance: "primary" | "secondary" | "tonal" | "danger" | "quiet";
  style?: ViewStyle | undefined;
  stretch?: boolean | undefined;
  onPress?: (() => void) | undefined;
  disabled?: boolean | undefined;
  busy?: boolean | undefined;
  fallback: ReactNode;
}

/** Metro picks SwiftUI/Compose on devices; non-native renderers keep the RN control. */
export function PlatformButton({ fallback }: PlatformButtonProps) {
  return <>{fallback}</>;
}
