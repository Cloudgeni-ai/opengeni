import type {
  BrowserAction,
  BrowserActionReceipt,
  BrowserObservation,
  InteractionSemanticNode,
} from "@opengeni/sdk/interaction";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useOpenGeniText } from "../messages/runtime";

type NativeOption = { value: string; label: string; selected: boolean; disabled: boolean };
type NativeSelect = {
  kind: "native-select";
  multiple: boolean;
  disabled: boolean;
  options: NativeOption[];
};

function focusedSelect(
  observation: BrowserObservation,
): { node: InteractionSemanticNode; control: NativeSelect } | null {
  if (observation.semantic?.kind !== "snapshot") return null;
  const pending = [...observation.semantic.roots];
  while (pending.length) {
    const node = pending.pop()!;
    if (node.children) pending.push(...node.children);
    if (
      node.ref !== observation.focusedRef ||
      !node.actions.includes("select") ||
      node.native?.platform !== "dom"
    )
      continue;
    const data = node.native.data as Partial<NativeSelect> | null;
    if (
      !data ||
      data.kind !== "native-select" ||
      typeof data.multiple !== "boolean" ||
      typeof data.disabled !== "boolean" ||
      !Array.isArray(data.options) ||
      data.options.length > 200
    )
      return null;
    if (
      data.options.some(
        (option) =>
          !option ||
          typeof option.value !== "string" ||
          typeof option.label !== "string" ||
          typeof option.selected !== "boolean" ||
          typeof option.disabled !== "boolean",
      )
    )
      return null;
    return { node, control: data as NativeSelect };
  }
  return null;
}

/** Human fallback for native popup windows missing from Chromium page frames. */
export function BrowserSelectControl(props: {
  /** Older controllers need an explicit read to discover native popup options. */
  manualFallback?: boolean;
  activation?: {
    observation: BrowserObservation | null;
    anchor: { x: number; y: number } | null;
  } | null;
  onDismiss?: () => void;
  observe: () => Promise<BrowserObservation>;
  act: (action: BrowserAction, observation: BrowserObservation) => Promise<BrowserActionReceipt>;
}) {
  const t = useOpenGeniText();
  const [snapshot, setSnapshot] = useState<BrowserObservation | null>(null);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [values, setValues] = useState<string[]>([]);
  const [anchor, setAnchor] = useState<{ x: number; y: number } | null>(null);
  const popupRef = useRef<HTMLDivElement | null>(null);
  const [position, setPosition] = useState<{ x: number; y: number; height: number } | null>(null);
  const panelRef = useRef<HTMLElement | null>(null);
  const request = useRef(0);
  // An immutable observation may contain duplicate values and labels.
  // Keep each option's identity stable while its selection state rerenders.
  const optionKeys = useRef(new WeakMap<NativeOption, number>());
  const nextOptionKey = useRef(0);
  const optionKey = (option: NativeOption) => {
    let key = optionKeys.current.get(option);
    if (key === undefined) {
      key = ++nextOptionKey.current;
      optionKeys.current.set(option, key);
    }
    return key;
  };
  useEffect(
    () => () => {
      request.current += 1;
    },
    [],
  );
  useEffect(() => {
    if (props.activation === undefined) return;
    ++request.current;
    const observation = props.activation?.observation;
    const selected = observation ? focusedSelect(observation) : null;
    setSnapshot(selected && observation ? observation : null);
    setAnchor(selected ? props.activation!.anchor : null);
    setOpen(Boolean(selected));
    setBusy(false);
    setError(null);
    setValues(
      selected?.control.options.filter((option) => option.selected).map((option) => option.value) ??
        [],
    );
  }, [props.activation]);
  useEffect(() => {
    if (open && !busy) panelRef.current?.focus({ preventScroll: true });
  }, [open, busy]);
  useLayoutEffect(() => {
    if (!anchor || !open) {
      setPosition(null);
      return;
    }
    const place = () => {
      const popup = popupRef.current;
      const parent = popup?.parentElement;
      if (!popup || !parent) return;
      setPosition({
        x: Math.max(12, Math.min(anchor.x, parent.clientWidth - popup.offsetWidth - 12)),
        y: Math.max(12, Math.min(anchor.y, parent.clientHeight - popup.offsetHeight - 12)),
        height: Math.max(48, parent.clientHeight - 60),
      });
    };
    place();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(place);
    if (popupRef.current?.parentElement) observer?.observe(popupRef.current.parentElement);
    if (popupRef.current) observer?.observe(popupRef.current);
    return () => observer?.disconnect();
  }, [anchor, open, busy, snapshot, error]);
  const selected = snapshot ? focusedSelect(snapshot) : null;
  const ambiguousValue = (value: string): boolean =>
    (selected?.control.options.filter((option) => option.value === value || option.label === value)
      .length ?? 0) !== 1;
  const load = async () => {
    const current = ++request.current;
    setOpen(true);
    setBusy(true);
    setSnapshot(null);
    setError(null);
    setAnchor(null);
    try {
      const observation = await props.observe();
      if (current !== request.current) return;
      setSnapshot(observation);
      setValues(
        focusedSelect(observation)
          ?.control.options.filter((option) => option.selected)
          .map((option) => option.value) ?? [],
      );
    } catch {
      if (current === request.current)
        // Server and transport text is diagnostic English; show only localized copy.
        setError(t("browserSelectControl.couldNotReadOptions"));
    } finally {
      if (current === request.current) setBusy(false);
    }
  };
  const apply = async (next: string[]) => {
    if (!snapshot || !selected || busy) return;
    const current = ++request.current;
    setBusy(true);
    setError(null);
    try {
      const receipt = await props.act(
        { type: "select", locator: { kind: "ref", ref: selected.node.ref }, values: next },
        snapshot,
      );
      if (receipt.state !== "completed") {
        if (current === request.current) {
          setError(t("browserSelectControl.selectionDidNotComplete"));
          setSnapshot(null); // Never replay an uncertain action.
        }
        return;
      }
      if (current === request.current) {
        setOpen(false);
        setSnapshot(null);
        props.onDismiss?.();
      }
    } catch {
      if (current === request.current) {
        setError(t("browserSelectControl.selectionFailedReadTheOptions"));
        setSnapshot(null); // Never replay an uncertain action.
      }
    } finally {
      if (current === request.current) setBusy(false);
    }
  };
  if (props.manualFallback === false && !open) return null;
  return (
    <div
      ref={popupRef}
      className="absolute z-10 max-w-[calc(100%-1.5rem)] text-og-control"
      style={
        anchor && open
          ? {
              left: position?.x ?? anchor.x,
              top: position?.y ?? anchor.y,
            }
          : { bottom: 12, left: 12 }
      }
    >
      {(props.manualFallback !== false && (!anchor || !open)) || error ? (
        <button
          type="button"
          className="rounded-og-sm border border-og-border bg-og-bg px-2 py-1 text-og-fg"
          disabled={busy}
          onClick={() => void load()}
          aria-expanded={open}
        >
          {t("browserSelectControl.chooseOption")}
        </button>
      ) : null}
      {open ? (
        <section
          ref={panelRef}
          tabIndex={-1}
          aria-label={t("browserSelectControl.pageSelectionOptions")}
          style={position ? { maxHeight: Math.min(288, position.height) } : undefined}
          onKeyDown={(event) => {
            if (event.key !== "Escape") return;
            event.preventDefault();
            event.stopPropagation();
            ++request.current;
            setOpen(false);
            setSnapshot(null);
            setBusy(false);
            props.onDismiss?.();
          }}
          className="mt-1 max-h-72 w-72 max-w-full overflow-auto rounded-og-sm border border-og-border bg-og-bg p-3 text-og-fg shadow-og-tw-lg"
        >
          <div className="flex items-center justify-between gap-2">
            <strong>{selected?.node.name || t("browserSelectControl.pageOptions")}</strong>
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                ++request.current;
                setOpen(false);
                setSnapshot(null);
                props.onDismiss?.();
              }}
              aria-label={t("browserSelectControl.closePageOptions")}
            >
              {t("browserSelectControl.close")}
            </button>
          </div>
          {busy ? (
            <p role="status">{t("browserSelectControl.loading")}</p>
          ) : error ? (
            <p role="alert">{error}</p>
          ) : !selected ? (
            <p>{t("browserSelectControl.clickADropdownInThe")}</p>
          ) : selected.control.disabled ? (
            <p>{t("browserSelectControl.thisControlIsDisabled")}</p>
          ) : (
            <>
              {selected.control.options.map((option) => {
                // Existing select actions accept value OR label. Refuse collisions
                // rather than choosing an unintended duplicate or another label.
                const ambiguous = ambiguousValue(option.value);
                const disabled = busy || option.disabled || ambiguous;
                return selected.control.multiple ? (
                  <label key={optionKey(option)} className="my-1 flex items-center gap-2">
                    <input
                      type="checkbox"
                      disabled={disabled}
                      checked={values.includes(option.value)}
                      onChange={(event) =>
                        setValues(
                          event.target.checked
                            ? [...values, option.value]
                            : values.filter((value) => value !== option.value),
                        )
                      }
                    />
                    {option.label || t("browserSelectControl.empty")}
                    {ambiguous ? ` ${t("browserSelectControl.ambiguousValue")}` : ""}
                  </label>
                ) : (
                  <button
                    key={optionKey(option)}
                    type="button"
                    disabled={disabled}
                    aria-pressed={option.selected}
                    className="my-1 block w-full rounded-og-sm border border-og-border px-2 py-1 text-left disabled:opacity-50"
                    onClick={() => void apply([option.value])}
                  >
                    {option.label || t("browserSelectControl.empty")}
                    {option.selected ? " ✓" : ""}
                    {ambiguous ? ` ${t("browserSelectControl.ambiguousValue")}` : ""}
                  </button>
                );
              })}
              {selected.control.multiple ? (
                <button
                  type="button"
                  disabled={busy || values.some(ambiguousValue)}
                  onClick={() => void apply(values)}
                >
                  {t("browserSelectControl.applySelection")}
                </button>
              ) : null}
            </>
          )}
        </section>
      ) : null}
    </div>
  );
}
