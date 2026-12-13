import { expect, test } from "bun:test";
import { useWindowLayerIsOpen, useWindowLayerOpen } from "../src/lib/window-layer";
import { flush, registerDom, renderComponent } from "./render-hook";

registerDom();

function Layer({ open }: { open: boolean }) {
  useWindowLayerOpen(open);
  return null;
}

const marked = () => document.documentElement.hasAttribute("data-window-layer-open");

test("the document is marked while any full-window layer is open", async () => {
  const first = await renderComponent(<Layer open={false} />);
  expect(marked()).toBe(false);
  await first.rerender(<Layer open />);
  expect(marked()).toBe(true);
  // A second layer over the first: closing either one keeps the mark.
  const second = await renderComponent(<Layer open />);
  await first.rerender(<Layer open={false} />);
  expect(marked()).toBe(true);
  await second.unmount();
  expect(marked()).toBe(false);
  await first.unmount();
  expect(marked()).toBe(false);
});

function CoveredChrome() {
  return <span data-covered={String(useWindowLayerIsOpen())} />;
}

test("chrome under a full-window layer knows while it is covered", async () => {
  const chrome = await renderComponent(<CoveredChrome />);
  const covered = () => chrome.container.querySelector("span")?.getAttribute("data-covered");
  expect(covered()).toBe("false");
  const layer = await renderComponent(<Layer open />);
  await flush();
  expect(covered()).toBe("true");
  await layer.rerender(<Layer open={false} />);
  await flush();
  expect(covered()).toBe("false");
  await layer.unmount();
  await chrome.unmount();
});
