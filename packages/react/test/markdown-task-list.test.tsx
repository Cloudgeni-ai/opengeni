import { expect, test } from "bun:test";
import { Markdown } from "../src/components/markdown";
import { registerDom, renderComponent } from "./render-hook";

registerDom();

test("each task-list checkbox says whether its task is done", async () => {
  const r = await renderComponent(
    <Markdown>{"- [x] Stand up staging\n- [ ] Schedule the cleanup"}</Markdown>,
  );
  const boxes = Array.from(r.container.querySelectorAll<HTMLInputElement>("input"));
  expect(boxes.map((box) => [box.getAttribute("aria-label"), box.checked, box.disabled])).toEqual([
    ["Done", true, true],
    ["To do", false, true],
  ]);
  await r.unmount();
});
