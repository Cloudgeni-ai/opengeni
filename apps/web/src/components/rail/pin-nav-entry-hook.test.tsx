import { afterAll, describe, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";

GlobalRegistrator.register();

// A save the test settles by hand, recording every change sent.
const sent: unknown[] = [];
let settle: () => void = () => undefined;
mock.module("@/components/sidebar-layout/use-sidebar-layout", () => ({
  useSidebarLayout: () => ({
    layout: { personal: { available: true } },
    options: null,
    update: (request: unknown) => {
      sent.push(request);
      return new Promise<void>((resolve) => {
        settle = resolve;
      });
    },
  }),
}));

const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { useNavEntryPin } = await import("./pin-nav-entry");

afterAll(() => GlobalRegistrator.unregister());

describe("the Meetings switch", () => {
  test("takes one change at a time, so a quick second toggle can't save out of order", async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    let pin: ReturnType<typeof useNavEntryPin> | undefined;
    function Probe() {
      pin = useNavEntryPin("w", "meetings");
      return null;
    }
    const root = createRoot(document.createElement("div"));
    await act(async () => root.render(<Probe />));
    expect(pin?.saving).toBe(false);
    await act(async () => pin!.setPinned(true));
    expect(pin?.pinned).toBe(true);
    expect(pin?.saving).toBe(true);
    await act(async () => pin!.setPinned(false));
    expect(sent).toHaveLength(1);
    await act(async () => settle());
    expect(pin?.saving).toBe(false);
    await act(async () => pin!.setPinned(false));
    expect(sent).toHaveLength(2);
    await act(async () => root.unmount());
  });
});
