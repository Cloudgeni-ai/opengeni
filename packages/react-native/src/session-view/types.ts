import type { ActivityItem, TimelineGroup, ToolCallItem } from "@opengeni/react/session";
import type { ChatClient } from "@opengeni/sdk";
import type { ReactNode } from "react";
import type { StyleProp, ViewStyle } from "react-native";
import type { OpenGeniNativeLabels, OpenGeniNativeTheme } from "../presentation";
import type { OpenGeniNativeSessionController } from "../use-native-session";

export const NO_COMPOSER_INSETS = { bottom: 0, left: 0, right: 0 } as const;

export const NO_RESTORED_RESOURCES: readonly unknown[] = [];

export type NativeToolRenderer = (
  item: ToolCallItem,
  context: { theme: OpenGeniNativeTheme; labels: OpenGeniNativeLabels; compact: boolean },
) => ReactNode;

export type NativeMessageRenderer = (
  text: string,
  role: "user" | "assistant" | "reasoning",
  context: { theme: OpenGeniNativeTheme },
) => ReactNode;

export interface NativeTurnSummaryContext {
  items: readonly ActivityItem[];
  toolCalls: readonly ToolCallItem[];
  outcome: Extract<TimelineGroup, { kind: "turn" }>["outcome"];
  failureText: string | undefined;
  durationMs: number | undefined;
  settled: boolean;
  contextCompactionCount: number;
}

export interface NativeTurnSummaryResult {
  content: string;
  accessibilityLabel?: string | undefined;
  duration?: string | null;
}

export type NativeTurnSummaryRenderer = (
  context: NativeTurnSummaryContext,
) => NativeTurnSummaryResult | null;

export interface NativeComposerActionContext {
  accessory?: ReactNode | undefined;
  labels: OpenGeniNativeLabels;
  theme: OpenGeniNativeTheme;
  busy: boolean;
  paused: boolean;
  runActive: boolean;
  canSubmit: boolean;
  draftSaving: boolean;
  submitLabel: string;
  /**
   * The other way to send while the agent works: Queue when Send steers,
   * Steer when Send queues. `null` when it is not offered: Send is not taking
   * its busy path, or there is nothing to send yet.
   */
  alternateSubmitLabel: string | null;
  onAttachDocument(): void;
  onAttachImage(): void;
  onTogglePause(): void;
  onSubmit(): void;
  onAlternateSubmit(): void;
}

export type NativeComposerActionRenderer = (context: NativeComposerActionContext) => ReactNode;

export interface NativeComposerRenderContext extends NativeComposerActionContext {
  value: string;
  onChangeText: (text: string) => void;
  placeholder: string;
}

export type NativeComposerRenderer = (context: NativeComposerRenderContext) => ReactNode;

export interface NativeComposerSurfaceContext {
  children: ReactNode;
  style: StyleProp<ViewStyle>;
}

export type NativeComposerSurfaceRenderer = (context: NativeComposerSurfaceContext) => ReactNode;

export interface OpenGeniNativeSessionViewProps {
  controller: OpenGeniNativeSessionController<ChatClient>;
  theme?: OpenGeniNativeTheme | undefined;
  labels?: Partial<OpenGeniNativeLabels> | undefined;
  header?: ReactNode | undefined;
  composerAccessory?: ReactNode | undefined;
  composerSafeAreaInsets?: { bottom: number; left: number; right: number };
  renderComposer?: NativeComposerRenderer | undefined;
  renderComposerActions?: NativeComposerActionRenderer | undefined;
  renderComposerSurface?: NativeComposerSurfaceRenderer | undefined;
  renderTool?: NativeToolRenderer | undefined;
  renderMessage?: NativeMessageRenderer | undefined;
  summarizeTurn?: NativeTurnSummaryRenderer | undefined;
  formatError?: ((error: Error) => string) | undefined;
  keyboardVerticalOffset?: number | undefined;
  testID?: string | undefined;
}
