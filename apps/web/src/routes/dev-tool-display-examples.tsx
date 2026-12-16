// DEV-only example host components for tool result display blocks, registered
// by the session-timeline harness (?scenario=cards). A real host registers its
// own components under the keys its tools put in `_meta["opengeni/display"]`.
// Props are untrusted plain JSON: read them defensively, never as HTML.
import type { ToolDisplayComponentProps, ToolDisplayComponents } from "@opengeni/react";
import { useMemo, useState } from "react";

function text(value: unknown): string {
  return typeof value === "string" || typeof value === "number" ? String(value) : "";
}

function rows(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value)
    ? value.filter((row): row is Record<string, unknown> => typeof row === "object" && row !== null)
    : [];
}

function WeatherCard({ props }: ToolDisplayComponentProps) {
  return (
    <section className="rounded-xl border border-border bg-surface p-4">
      <div className="flex items-baseline justify-between gap-3">
        <h3 className="text-sm font-semibold text-fg">{text(props.city)}</h3>
        <span className="text-3xl font-semibold tabular-nums text-fg">{text(props.celsius)}°</span>
      </div>
      <p className="text-xs text-fg-muted">{text(props.summary)}</p>
      <ol className="mt-3 grid grid-cols-4 gap-2 text-center text-xs">
        {rows(props.hourly).map((hour) => (
          <li className="rounded-md bg-bg px-1 py-1.5" key={text(hour.hour)}>
            <div className="text-fg-muted">{text(hour.hour)}:00</div>
            <div className="font-medium tabular-nums text-fg">{text(hour.celsius)}°</div>
          </li>
        ))}
      </ol>
    </section>
  );
}

function OrderList({ props, send, readOnly }: ToolDisplayComponentProps) {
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
    <section className="rounded-xl border border-border bg-surface p-3">
      <div className="mb-2 flex items-center justify-between gap-2">
        <h3 className="text-sm font-semibold text-fg">Your orders</h3>
        <label className="flex items-center gap-1.5 text-xs text-fg-muted">
          <input
            checked={openOnly}
            onChange={(event) => setOpenOnly(event.target.checked)}
            type="checkbox"
          />
          Open only
        </label>
      </div>
      <ul className="divide-y divide-border">
        {shown.map((order) => {
          const id = text(order.id);
          return (
            <li key={id}>
              <label className="flex items-center gap-2 py-1.5 text-sm">
                <input
                  checked={picked.includes(id)}
                  disabled={readOnly}
                  onChange={() => toggle(id)}
                  type="checkbox"
                />
                <span className="font-mono text-xs text-fg-muted">{id}</span>
                <span className="min-w-0 flex-1 truncate text-fg">{text(order.item)}</span>
                <span className="tabular-nums text-fg-muted">${text(order.total)}</span>
              </label>
            </li>
          );
        })}
      </ul>
      {readOnly ? null : (
        <button
          className="mt-2 rounded-md bg-brand px-3 py-1.5 text-xs font-medium text-white disabled:opacity-50"
          disabled={picked.length === 0 || sent}
          onClick={() => void submit()}
          type="button"
        >
          {sent ? "Sent" : `Send ${picked.length || ""} picked`.replace("  ", " ")}
        </button>
      )}
    </section>
  );
}

export const labDisplayComponents: ToolDisplayComponents = {
  "weather-card": WeatherCard,
  "order-list": OrderList,
};
