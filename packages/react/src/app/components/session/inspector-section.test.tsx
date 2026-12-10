import { afterAll, beforeAll, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";

let React: typeof import("react");
let createRoot: typeof import("react-dom/client").createRoot;
let useInspectorSection: typeof import("./inspector").useInspectorSection;
let ownsDom = false;

beforeAll(async () => {
  ownsDom = !GlobalRegistrator.isRegistered;
  if (ownsDom) GlobalRegistrator.register();
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  React = await import("react");
  ({ createRoot } = await import("react-dom/client"));
  ({ useInspectorSection } = await import("./inspector"));
});

afterAll(() => {
  if (ownsDom) GlobalRegistrator.unregister();
});

test("Inspect context shows the Context tab, on a cold open and on an inspector already open", async () => {
  let section = "";
  let choose: (next: string) => void = () => undefined;
  function Probe({ request }: { request: number | undefined }) {
    [section, choose] = useInspectorSection(request);
    return null;
  }
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    await React.act(async () => root.render(<Probe request={undefined} />));
    expect(section).toBe("overview");
    await React.act(async () => root.render(<Probe request={1} />));
    expect(section).toBe("context");
    // The person moves on, then asks again.
    await React.act(async () => choose("overview"));
    expect(section).toBe("overview");
    await React.act(async () => root.render(<Probe request={2} />));
    expect(section).toBe("context");
    // Opened by the request: Context from the first frame.
    await React.act(async () => root.unmount());
    const cold = createRoot(container);
    await React.act(async () => cold.render(<Probe request={3} />));
    expect(section).toBe("context");
    await React.act(async () => cold.unmount());
  } finally {
    container.remove();
  }
});
