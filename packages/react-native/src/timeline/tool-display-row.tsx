import { Component, type ErrorInfo, type ReactNode } from "react";
import { Pressable, Text, View } from "react-native";
import { useOpenGeniText } from "@opengeni/react/messages";
import {
  resolveToolDisplay,
  toolDisplayNoticeText,
  useToolDisplayHost,
  type ToolResultDisplayFallback,
} from "@opengeni/react/tool-display-model";
import type { ToolDisplayItem } from "@opengeni/react/session";
import { useOpenNativeLink } from "../links";
import { fontStyle, useNativeTimelineTheme } from "./theme";
import { TEXT_CONTROL_SLOP } from "./touch-target";

/**
 * A tool result's display block in the answer, as on web: the host's
 * registered component, else the tool's fallback link. The timeline leaves
 * out a display that would draw nothing, so this never lays out an empty box.
 */
export function NativeToolDisplayRow({ item }: { item: ToolDisplayItem }) {
  const t = useOpenGeniText();
  const host = useToolDisplayHost();
  const presentation = resolveToolDisplay(item, host?.components);
  if (!presentation) return null;
  if (presentation.kind === "link") {
    return <FallbackLink fallback={presentation.fallback} />;
  }
  if (presentation.kind === "refused") {
    return (
      <View style={{ gap: 4 }}>
        {presentation.fallback ? <FallbackLink fallback={presentation.fallback} /> : null}
        <Notice text={toolDisplayNoticeText(t, { refusal: presentation.refusal })} />
      </View>
    );
  }
  const { Component: HostComponent, display } = presentation;
  const readOnly = host?.readOnly === true || !host?.send;
  return (
    <ToolDisplayBoundary
      resetKey={`${item.id}:${display.component}`}
      fallback={
        <View style={{ gap: 4 }}>
          {display.fallback ? <FallbackLink fallback={display.fallback} /> : null}
          <Notice text={toolDisplayNoticeText(t, { failedComponent: display.component })} />
        </View>
      }
    >
      <HostComponent
        props={display.props}
        component={display.component}
        callId={item.callId}
        send={readOnly ? undefined : host?.send}
        readOnly={readOnly}
      />
    </ToolDisplayBoundary>
  );
}

function FallbackLink({ fallback }: { fallback: ToolResultDisplayFallback }) {
  const theme = useNativeTimelineTheme();
  const openLink = useOpenNativeLink();
  return (
    <Pressable
      accessibilityRole="link"
      hitSlop={TEXT_CONTROL_SLOP}
      onPress={() => openLink(fallback.url)}
      style={{ alignSelf: "flex-start" }}
    >
      <Text
        style={{
          ...fontStyle(theme, 500),
          fontSize: theme.size.base,
          color: theme.colors.accent,
          textDecorationLine: "underline",
        }}
      >
        {fallback.label}
      </Text>
    </Pressable>
  );
}

function Notice({ text }: { text: string }) {
  const theme = useNativeTimelineTheme();
  return (
    <Text style={{ ...fontStyle(theme), fontSize: theme.size.sm, color: theme.colors["fg-muted"] }}>
      {text}
    </Text>
  );
}

type BoundaryState = { failed: boolean; resetKey: string };

/** One host component failing draws its fallback, never a broken chat. */
class ToolDisplayBoundary extends Component<
  { resetKey: string; fallback: ReactNode; children: ReactNode },
  BoundaryState
> {
  state: BoundaryState = { failed: false, resetKey: this.props.resetKey };

  static getDerivedStateFromError(): Partial<BoundaryState> {
    return { failed: true };
  }

  static getDerivedStateFromProps(
    props: { resetKey: string },
    state: BoundaryState,
  ): Partial<BoundaryState> | null {
    return props.resetKey !== state.resetKey ? { failed: false, resetKey: props.resetKey } : null;
  }

  componentDidCatch(error: unknown, info: ErrorInfo): void {
    console.error("Tool result display failed to render", error, info.componentStack);
  }

  render(): ReactNode {
    return this.state.failed ? this.props.fallback : this.props.children;
  }
}
