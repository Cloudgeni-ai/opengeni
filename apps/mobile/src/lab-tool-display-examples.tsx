// Example host components for tool result display blocks in the reference lab
// (opengeni://lab?scenario=cards). The web harness registers web components
// under the same keys; both get the same props. Props are untrusted plain
// JSON: read them defensively, never as markup.
import type {
  ToolDisplayComponentProps,
  ToolDisplayComponents,
} from "@opengeni/react/tool-display-model";
import { useNativeTimelineTheme } from "@opengeni/react-native/timeline";
import { useMemo, useState } from "react";
import { Pressable, Switch, Text, View } from "react-native";

function text(value: unknown): string {
  return typeof value === "string" || typeof value === "number" ? String(value) : "";
}

function rows(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value)
    ? value.filter((row): row is Record<string, unknown> => typeof row === "object" && row !== null)
    : [];
}

function Card({ children }: { children: React.ReactNode }) {
  const theme = useNativeTimelineTheme();
  return (
    <View
      style={{
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors["surface-1"],
        borderRadius: 14,
        padding: 14,
        gap: 8,
      }}
    >
      {children}
    </View>
  );
}

function WeatherCard({ props }: ToolDisplayComponentProps) {
  const theme = useNativeTimelineTheme();
  return (
    <Card>
      <View
        style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "baseline" }}
      >
        <Text style={{ color: theme.colors.fg, fontSize: 15, fontWeight: "600" }}>
          {text(props.city)}
        </Text>
        <Text style={{ color: theme.colors.fg, fontSize: 30, fontWeight: "600" }}>
          {text(props.celsius)}°
        </Text>
      </View>
      <Text style={{ color: theme.colors["fg-muted"], fontSize: 13 }}>{text(props.summary)}</Text>
      <View style={{ flexDirection: "row", gap: 8 }}>
        {rows(props.hourly).map((hour) => (
          <View
            key={text(hour.hour)}
            style={{
              flex: 1,
              alignItems: "center",
              paddingVertical: 6,
              borderRadius: 8,
              backgroundColor: theme.colors.bg,
            }}
          >
            <Text style={{ color: theme.colors["fg-muted"], fontSize: 12 }}>
              {text(hour.hour)}:00
            </Text>
            <Text style={{ color: theme.colors.fg, fontSize: 13, fontWeight: "500" }}>
              {text(hour.celsius)}°
            </Text>
          </View>
        ))}
      </View>
    </Card>
  );
}

function OrderList({ props, send, readOnly }: ToolDisplayComponentProps) {
  const theme = useNativeTimelineTheme();
  const orders = rows(props.orders);
  const [openOnly, setOpenOnly] = useState(true);
  const [picked, setPicked] = useState<string[]>([]);
  const [sent, setSent] = useState(false);
  const shown = useMemo(
    () => (openOnly ? orders.filter((order) => order.status === "open") : orders),
    [openOnly, orders],
  );
  const toggle = (id: string) =>
    setPicked((current) =>
      current.includes(id) ? current.filter((entry) => entry !== id) : [...current, id],
    );
  const submit = async () => {
    if (!send || picked.length === 0) return;
    // The picks ride with this one message as hidden model context.
    const ok = await send(`Chase ${picked.length === 1 ? "this order" : "these orders"}`, {
      modelContext: `Orders picked in the order list: ${picked.join(", ")}`,
    });
    if (ok) setSent(true);
  };
  return (
    <Card>
      <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center" }}>
        <Text style={{ color: theme.colors.fg, fontSize: 15, fontWeight: "600" }}>Your orders</Text>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          <Text style={{ color: theme.colors["fg-muted"], fontSize: 13 }}>Open only</Text>
          <Switch value={openOnly} onValueChange={setOpenOnly} />
        </View>
      </View>
      {shown.map((order) => {
        const id = text(order.id);
        const on = picked.includes(id);
        return (
          <Pressable
            key={id}
            accessibilityRole="checkbox"
            accessibilityState={{ checked: on, disabled: readOnly }}
            disabled={readOnly}
            onPress={() => toggle(id)}
            style={{ flexDirection: "row", alignItems: "center", gap: 10, paddingVertical: 6 }}
          >
            <View
              style={{
                width: 20,
                height: 20,
                borderRadius: 5,
                borderWidth: 1.5,
                borderColor: on ? theme.colors.accent : theme.colors.border,
                backgroundColor: on ? theme.colors.accent : "transparent",
              }}
            />
            <Text
              style={{
                color: theme.colors["fg-muted"],
                fontSize: 12,
                fontVariant: ["tabular-nums"],
              }}
            >
              {id}
            </Text>
            <Text style={{ flex: 1, color: theme.colors.fg, fontSize: 15 }} numberOfLines={1}>
              {text(order.item)}
            </Text>
            <Text style={{ color: theme.colors["fg-muted"], fontSize: 14 }}>
              ${text(order.total)}
            </Text>
          </Pressable>
        );
      })}
      {readOnly ? null : (
        <Pressable
          accessibilityRole="button"
          disabled={picked.length === 0 || sent}
          onPress={() => void submit()}
          style={{
            alignSelf: "flex-start",
            paddingHorizontal: 14,
            paddingVertical: 8,
            borderRadius: 8,
            backgroundColor: theme.colors.accent,
            opacity: picked.length === 0 || sent ? 0.5 : 1,
          }}
        >
          <Text style={{ color: "#fff", fontSize: 14, fontWeight: "600" }}>
            {sent ? "Sent" : picked.length > 0 ? `Send ${picked.length} picked` : "Send picked"}
          </Text>
        </Pressable>
      )}
    </Card>
  );
}

export const labDisplayComponents: ToolDisplayComponents = {
  "weather-card": WeatherCard,
  "order-list": OrderList,
};
