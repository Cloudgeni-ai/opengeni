// The shared list-search hook on a real router: typing, Back and Forward,
// in-app returns, and what a fresh open shows.
import { afterAll, expect, setSystemTime, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act } from "react";

GlobalRegistrator.register({ url: "https://app.example.test" });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { mountListRoutes } = await import("./list-search-test-router");
const {
  listReturnSearch,
  listReturnSearchAt,
  returnToList,
  useForgetListSearchesOnSubjectChange,
  useListSearch,
} = await import("@opengeni/react/app/lib/list-search");
const { createRoot } = await import("react-dom/client");

afterAll(() => {
  setSystemTime();
  GlobalRegistrator.unregister();
});

function List() {
  const list = useListSearch("things:ws", ["q"]);
  return (
    <input
      type="search"
      value={list.values.q}
      onChange={(event) => list.set({ q: event.target.value })}
    />
  );
}
const routes = [{ path: "/things", render: () => <List /> }];

test("typing replaces the address; Back and Forward move between pages, not keystrokes", async () => {
  const view = await mountListRoutes(routes, "/things");
  try {
    const before = view.router.history.length;
    await view.type("a");
    await view.type("ab");
    await view.type("abc");
    expect(view.router.history.length).toBe(before);
    expect(view.search().get("q")).toBe("abc");
    await view.leave();
    await view.back();
    expect(view.searchbox()?.value).toBe("abc");
    await act(async () => view.router.history.forward());
    await act(async () => view.router.history.back());
    expect(view.searchbox()?.value).toBe("abc");
  } finally {
    await view.unmount();
  }
});

test("an in-app return restores the search; one that never landed lapses", async () => {
  const view = await mountListRoutes(routes, "/things");
  try {
    await view.type("report");
    await view.leave();
    returnToList("things:ws");
    await view.leave("/things");
    expect(view.searchbox()?.value).toBe("report");
    expect(view.search().get("q")).toBe("report");

    // A return asked for, then a different page opened instead.
    await view.leave();
    returnToList("things:ws");
    setSystemTime(new Date(Date.now() + 60_000));
    await view.leave("/things");
    expect(view.searchbox()?.value).toBe("");
  } finally {
    setSystemTime();
    await view.unmount();
  }
});

test("a trailing slash and an oversized value don't break the list", async () => {
  const view = await mountListRoutes(routes, `/things/?q=${"x".repeat(2_000)}`);
  try {
    expect(view.searchbox()?.value.length).toBe(500);
    await view.type("short");
    expect(view.search().get("q")).toBe("short");
    await view.leave();
    await view.back();
    expect(view.searchbox()?.value).toBe("short");
  } finally {
    await view.unmount();
  }
});

test("an access recheck keeps remembered searches; another person signing in forgets them", async () => {
  const view = await mountListRoutes(routes, "/things");
  function Subject({ id }: { id: string | null }) {
    useForgetListSearchesOnSubjectChange(id);
    return null;
  }
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    await view.type("eng");
    await act(async () => root.render(<Subject id="user-a" />));
    // A recheck may clear and reinstall the same person.
    await act(async () => root.render(<Subject id={null} />));
    await act(async () => root.render(<Subject id="user-a" />));
    expect(listReturnSearch("things:ws")).toEqual({ q: "eng" });
    await act(async () => root.render(<Subject id="user-b" />));
    expect(listReturnSearch("things:ws")).toEqual({});
  } finally {
    await act(async () => root.unmount());
    await view.unmount();
  }
});

test("a way back that knows only the list's page finds its last search", async () => {
  const view = await mountListRoutes(routes, "/things");
  try {
    expect(listReturnSearchAt("/things")).toEqual({});
    await view.type("invoice");
    await view.leave();
    expect(listReturnSearchAt("/things")).toEqual({ q: "invoice" });
    expect(listReturnSearchAt("/things/")).toEqual({ q: "invoice" });
    expect(listReturnSearchAt("/elsewhere")).toEqual({});
  } finally {
    await view.unmount();
  }
});
