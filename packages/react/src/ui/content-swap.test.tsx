import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { Root } from "react-dom/client";

GlobalRegistrator.register({ url: "https://example.test" });
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT =
  true;

const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { ContentSwap, LoadState, useHeldWhileLoading } = await import("./content-swap");

afterAll(() => GlobalRegistrator.unregister());

function List({ items, filter }: { items: string[] | undefined; filter: string }) {
  const held = useHeldWhileLoading(items, filter);
  if (!held.value) return <p data-skeleton="">Loading</p>;
  return (
    <ContentSwap swapKey={held.key} stale={held.stale}>
      <ul data-list={held.key}>
        {held.value.map((item) => (
          <li key={item}>{item}</li>
        ))}
      </ul>
    </ContentSwap>
  );
}

let root: Root;
let host: HTMLElement;
beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

const render = async (items: string[] | undefined, filter: string) => {
  await act(async () => root.render(<List items={items} filter={filter} />));
  const swap = host.querySelector("[data-content-swap]");
  return {
    skeleton: host.querySelector("[data-skeleton]") !== null,
    list: host.querySelector("[data-list]")?.getAttribute("data-list") ?? null,
    text: host.querySelector("ul")?.textContent ?? null,
    stale: swap?.hasAttribute("data-stale") ?? false,
    busy: swap?.getAttribute("aria-busy") ?? null,
    reducedMotion: swap?.innerHTML.includes("motion-reduce:animate-none") ?? false,
    inert: swap?.hasAttribute("inert") ?? false,
  };
};

describe("ContentSwap", () => {
  test("the first load shows its skeleton; a switch keeps the old list, dimmed, until the new one is ready", async () => {
    expect((await render(undefined, "all")).skeleton).toBe(true);
    expect(await render(["a", "b"], "all")).toMatchObject({ list: "all", stale: false });
    // Switched to Yours, still loading: the old list stays, marked busy.
    expect(await render(undefined, "yours")).toMatchObject({
      skeleton: false,
      list: "all",
      text: "ab",
      stale: true,
      busy: "true",
      // Not clickable, focusable or keyboard-operable while it stands in.
      inert: true,
    });
    // Loaded: the new list replaces it and fades in (not under reduced motion).
    expect(await render(["b"], "yours")).toMatchObject({
      list: "yours",
      text: "b",
      stale: false,
      busy: null,
      reducedMotion: true,
      inert: false,
    });
  });

  test("another scope (workspace, agent, app) never shows the previous one's list", async () => {
    function Scoped(props: { items: string[] | undefined; scope: string }) {
      const held = useHeldWhileLoading(props.items, "all", props.scope);
      return held.value ? <ul>{held.value.join(",")}</ul> : <p data-skeleton="">Loading</p>;
    }
    await act(async () => root.render(<Scoped items={["a"]} scope="workspace-a" />));
    await act(async () => root.render(<Scoped items={undefined} scope="workspace-b" />));
    expect(host.querySelector("[data-skeleton]")).not.toBeNull();
    expect(host.querySelector("ul")).toBeNull();
  });
});

describe("LoadState", () => {
  const wait = (ms: number) =>
    act(async () => {
      await new Promise((resolve) => setTimeout(resolve, ms));
    });
  const show = (props: { pending: boolean; stale?: boolean; empty?: boolean; error?: boolean }) =>
    act(async () =>
      root.render(
        <LoadState
          pending={props.pending}
          stale={props.stale}
          error={props.error ? <p data-error="">Failed</p> : null}
          empty={props.empty ? <p data-empty="">Nothing here</p> : null}
          skeleton={<p data-skeleton="">Loading</p>}
        >
          <ul data-list="" />
        </LoadState>,
      ),
    );
  const state = () => ({
    skeleton: host.querySelector("[data-skeleton]") !== null,
    empty: host.querySelector("[data-empty]") !== null,
    list: host.querySelector("[data-list]") !== null,
    error: host.querySelector("[data-error]") !== null,
    dimmed: host.querySelector("[data-load-state]")?.className.includes("opacity-60") ?? false,
    inert: host.querySelector("[data-load-state]")?.hasAttribute("inert") ?? false,
  });

  test("a first load shows nothing, then the skeleton only once it is slow", async () => {
    await show({ pending: true });
    expect(state()).toMatchObject({ skeleton: false, empty: false, list: false });
    await wait(300);
    expect(state().skeleton).toBe(true);
    await show({ pending: false });
    expect(state()).toMatchObject({ skeleton: false, list: true });
  });

  test("a fast load never shows the skeleton", async () => {
    await show({ pending: true });
    await wait(50);
    await show({ pending: false });
    await wait(300);
    expect(state()).toMatchObject({ skeleton: false, list: true });
  });

  test("stale content stays inert, and dims only when the load is slow", async () => {
    await show({ pending: false, stale: true });
    expect(state()).toMatchObject({ list: true, inert: true, dimmed: false, skeleton: false });
    await wait(300);
    expect(state()).toMatchObject({ list: true, dimmed: true });
    await show({ pending: false });
    expect(state()).toMatchObject({ list: true, inert: false, dimmed: false });
  });

  test("the empty state shows only once this view is known to be empty", async () => {
    // An earlier view's emptiness standing in is not this view's empty state.
    await show({ pending: false, stale: true, empty: true });
    expect(state()).toMatchObject({ empty: false, skeleton: false });
    await show({ pending: false, empty: true });
    expect(state()).toMatchObject({ empty: true, skeleton: false });
  });

  test("an error wins over everything else", async () => {
    await show({ pending: true, error: true });
    expect(state()).toMatchObject({ error: true, skeleton: false });
  });
});
