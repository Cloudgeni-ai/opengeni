import { expect, test } from "bun:test";
import { registerDom, renderHook } from "../../../test/render-hook";
import { useCreationHandoffSeed } from "./session-creation-handoff";

registerDom();

type Seed = { id: string; status: string };
const created: Seed = { id: "A", status: "queued" };

test("the created session stays the seed after the app retires its handoff", async () => {
  // The app retires the handoff as soon as the first prompt reaches the event
  // feed, which can be before the chat's own detail read answers. The seed
  // must outlive it, or the page drops to its loading view for a moment.
  const rendered = await renderHook(
    ({ sessionId, handoff }: { sessionId: string; handoff: Seed | null }) =>
      useCreationHandoffSeed(sessionId, handoff),
    { sessionId: "A", handoff: created as Seed | null },
  );
  expect(rendered.result.current).toBe(created);
  await rendered.rerender({ sessionId: "A", handoff: null });
  expect(rendered.result.current).toBe(created);
  await rendered.unmount();
});

test("another chat never sees the retained seed", async () => {
  const rendered = await renderHook(
    ({ sessionId, handoff }: { sessionId: string; handoff: Seed | null }) =>
      useCreationHandoffSeed(sessionId, handoff),
    { sessionId: "A", handoff: created as Seed | null },
  );
  await rendered.rerender({ sessionId: "B", handoff: null });
  expect(rendered.result.current).toBeNull();
  await rendered.rerender({ sessionId: "B", handoff: created });
  expect(rendered.result.current).toBeNull();
  await rendered.unmount();
});
