import { isRecord } from "@opengeni/contracts/values";

// Enough arrow presses for a 0 to 100 slider end to end, twice over.
export const SLIDER_MAX_KEY_PRESSES = 250;

export const SLIDER_HORIZONTAL_KEYS = { raise: "ArrowRight", lower: "ArrowLeft" };

export const SLIDER_VERTICAL_KEYS = { raise: "ArrowUp", lower: "ArrowDown" };

export const SLIDER_OPPOSITE_KEY: Record<string, string> = {
  ArrowRight: "ArrowLeft",
  ArrowLeft: "ArrowRight",
  ArrowUp: "ArrowDown",
  ArrowDown: "ArrowUp",
};

// Page sliders often step in tenths, which add up to values like
// 0.30000000000000004; those count as the value asked for.
export function sameSliderValue(a: number, b: number): boolean {
  return Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(a), Math.abs(b));
}

export type SliderState = {
  kind: "range" | "aria";
  value: number | null;
  min: number | null;
  max: number | null;
  /** For a range input, the value it would take for the requested one. */
  nearest: number | null;
  disabled: boolean;
  /** The slider says it runs up and down. */
  vertical: boolean;
};

export function sliderState(value: unknown): SliderState | null {
  if (!isRecord(value) || (value.kind !== "range" && value.kind !== "aria")) return null;
  const number = (field: unknown): number | null =>
    typeof field === "number" && Number.isFinite(field) ? field : null;
  return {
    kind: value.kind,
    value: number(value.value),
    min: number(value.min),
    max: number(value.max),
    nearest: number(value.nearest),
    disabled: value.disabled === true,
    vertical: value.vertical === true,
  };
}

// A native range input, or an element with role slider and its ARIA value. A
// control is disabled the way a person meets it: disabled itself or by a
// disabled fieldset, or marked aria-disabled on itself or an ancestor.
export const SLIDER_STATE_FUNCTION = `function(expected) {
  if (!(this instanceof Element) || !this.isConnected) return { kind: "other" };
  const number = (text) => {
    if (text === null || text === undefined || String(text).trim() === "") return null;
    const parsed = Number(text);
    return Number.isFinite(parsed) ? parsed : null;
  };
  const disabled = this.matches(":disabled") || this.closest('[aria-disabled="true"]') !== null;
  if (String(this.tagName || "").toLowerCase() === "input" && String(this.type).toLowerCase() === "range") {
    let nearest = null;
    if (typeof expected === "number") {
      const probe = this.ownerDocument.createElement("input");
      probe.type = "range";
      for (const name of ["min", "max", "step"]) if (this.hasAttribute(name)) probe.setAttribute(name, this.getAttribute(name));
      probe.value = String(expected);
      nearest = Number(probe.value);
    }
    return {
      kind: "range",
      value: number(this.value),
      min: number(this.min) ?? 0,
      max: number(this.max) ?? 100,
      nearest,
      disabled,
      vertical: false,
    };
  }
  if (String(this.getAttribute("role") || "").toLowerCase() !== "slider") return { kind: "other" };
  return {
    kind: "aria",
    value: number(this.getAttribute("aria-valuenow")),
    min: number(this.getAttribute("aria-valuemin")),
    max: number(this.getAttribute("aria-valuemax")),
    disabled,
    vertical: String(this.getAttribute("aria-orientation") || "").toLowerCase() === "vertical",
  };
}`;

// Sets a native range input through the prototype setter, which bypasses the
// per-instance value trackers frameworks install, then notifies listeners as
// a drag does.
export const SET_RANGE_VALUE_FUNCTION = `async function(expected) {
  if (!(this instanceof HTMLInputElement) || !this.isConnected) return { kind: "gone" };
  if (this.matches(":disabled") || this.closest('[aria-disabled="true"]') !== null) return { kind: "disabled" };
  const view = this.ownerDocument.defaultView;
  const setter = Object.getOwnPropertyDescriptor(view.HTMLInputElement.prototype, "value").set;
  this.focus();
  setter.call(this, String(expected));
  this.dispatchEvent(new view.Event("input", { bubbles: true, composed: true }));
  this.dispatchEvent(new view.Event("change", { bubbles: true }));
  await Promise.resolve();
  return this.isConnected && Number(this.value) === Number(expected) ? { kind: "set" } : { kind: "lost" };
}`;
