import { Pressable, Text } from "react-native";
import type { OpenGeniNativeTheme } from "../presentation";
import { styles } from "./styles";

export function ActionButton({
  accessibilityLabel,
  compact = false,
  disabled = false,
  label,
  onPress,
  theme,
  variant = "primary",
}: {
  accessibilityLabel?: string | undefined;
  compact?: boolean | undefined;
  disabled?: boolean | undefined;
  label: string;
  onPress: () => void;
  theme: OpenGeniNativeTheme;
  variant?: "primary" | "quiet" | "danger";
}) {
  const colors =
    variant === "primary"
      ? {
          background: theme.colors.accent,
          foreground: theme.colors.accentForeground,
          border: theme.colors.accent,
        }
      : variant === "danger"
        ? {
            background: "transparent",
            foreground: theme.colors.danger,
            border: theme.colors.danger,
          }
        : {
            background: "transparent",
            foreground: theme.colors.secondaryText,
            border: theme.colors.border,
          };
  return (
    <Pressable
      accessibilityLabel={accessibilityLabel ?? label}
      accessibilityRole="button"
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [
        styles.button,
        compact && styles.compactButton,
        {
          backgroundColor: colors.background,
          borderColor: colors.border,
          opacity: disabled ? 0.42 : pressed ? 0.72 : 1,
        },
      ]}
    >
      <Text
        style={[
          styles.buttonText,
          compact && styles.compactButtonText,
          { color: colors.foreground },
        ]}
      >
        {label}
      </Text>
    </Pressable>
  );
}

export function formatBytes(value: number | null): string {
  if (value === null) return "";
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${Math.round(value / 1024)} KB`;
  return `${(value / (1024 * 1024)).toFixed(1)} MB`;
}
