export const NATIVE_DATE_TIME_FORMATS: Readonly<Record<string, string>> = {
  date: "YYYY-MM-DD",
  time: "HH:MM in 24-hour time, optionally HH:MM:SS",
  "datetime-local": "YYYY-MM-DDTHH:MM",
  month: "YYYY-MM",
  week: "YYYY-Www",
};

// Resolves a native date/time input from the input itself or from one of the
// parts in its user-agent shadow root. Inputs cannot host author shadow roots,
// so a shadow root whose host is an input is always the browser's own.
const NATIVE_DATE_TIME_HOST_SOURCE = `
  const nativeDateTimeHost = (node) => {
    let element = node;
    for (let depth = 0; depth < 4 && element; depth++) {
      if (String(element.tagName || "").toLowerCase() === "input") break;
      const root = typeof element.getRootNode === "function" ? element.getRootNode() : null;
      element = root && root.host ? root.host : null;
    }
    if (!element || String(element.tagName || "").toLowerCase() !== "input") return null;
    const type = String(element.type || "").toLowerCase();
    return ${JSON.stringify(Object.keys(NATIVE_DATE_TIME_FORMATS))}.includes(type) ? element : null;
  };`;

export const INSPECT_NATIVE_DATE_TIME_FILL_FUNCTION = `function(expected) {${NATIVE_DATE_TIME_HOST_SOURCE}
  const input = nativeDateTimeHost(this);
  if (!input) return { kind: "other" };
  const type = String(input.type).toLowerCase();
  const part = input !== this;
  if (input.disabled || input.readOnly) return { kind: "not_editable", type, part };
  const probe = input.ownerDocument.createElement("input");
  probe.type = type;
  probe.value = String(expected);
  if (probe.value !== String(expected)) return { kind: "invalid_value", type, part };
  return { kind: "native", type, part };
}`;

// The prototype setter bypasses per-instance value trackers that frameworks
// install, so their input listeners see the change as user input.
export const SET_NATIVE_DATE_TIME_VALUE_FUNCTION = `async function(expected) {${NATIVE_DATE_TIME_HOST_SOURCE}
  const input = nativeDateTimeHost(this);
  if (!input || !input.isConnected) return false;
  const view = input.ownerDocument.defaultView;
  const setter = Object.getOwnPropertyDescriptor(view.HTMLInputElement.prototype, "value").set;
  input.focus();
  setter.call(input, String(expected));
  input.dispatchEvent(new view.Event("input", { bubbles: true, composed: true }));
  input.dispatchEvent(new view.Event("change", { bubbles: true }));
  await Promise.resolve();
  return input.isConnected && input.value === String(expected);
}`;
