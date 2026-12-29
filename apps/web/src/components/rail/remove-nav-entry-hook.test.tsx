import { afterAll, describe, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";

GlobalRegistrator.register();

// What is saved when each queued change's turn comes: the Meetings pin,
// saved in between, un-hid Meetings and hid nothing else.
let saved: { hiddenNavEntries: string[] } = { hiddenNavEntries: ["meetings"] };
const sent: unknown[] = [];
mock.module("@/components/sidebar-layout/use-sidebar-layout", () => ({
  useSidebarLayout: () => ({
    layout: { personal: { available: true, options: null } },
    options: { hiddenNavEntries: ["meetings"] },
    updateFrom: (compose: (options: typeof saved) => unknown) => {
      saved = { hiddenNavEntries: [] };
      sent.push(compose(saved));
      return Promise.resolve();
    },
  }),
}));
mock.module("sonner", () => ({
  toast: Object.assign(() => undefined, { error: () => undefined }),
}));

const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { useRemoveNavEntry } = await import("./hidden-nav-entries");

afterAll(() => GlobalRegistrator.unregister());

describe("removing an entry from the sidebar", () => {
  test("builds on what is saved when its turn comes, so it doesn't hide Meetings again", async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    let remove: ReturnType<typeof useRemoveNavEntry>;
    function Probe() {
      remove = useRemoveNavEntry("w");
      return null;
    }
    const root = createRoot(document.createElement("div"));
    await act(async () => root.render(<Probe />));
    await act(async () => remove!("agents", "Agents"));
    expect(sent).toEqual([
      {
        scope: "personal",
        changes: [{ op: "options", hiddenNavEntries: ["agents"] }],
      },
    ]);
    act(() => root.unmount());
  });
});
