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

test("the seed is spent once the chat's read answers or another chat opens", async () => {
  // The web page is not remounted per chat: going A → B → A must not show
  // A's creation snapshot (queued, no title) again.
  type Props = { sessionId: string; handoff: Seed | null; answered: boolean };
  const rendered = await renderHook(
    ({ sessionId, handoff, answered }: Props) =>
      useCreationHandoffSeed(sessionId, handoff, answered),
    { sessionId: "A", handoff: created as Seed | null, answered: false },
  );
  await rendered.rerender({ sessionId: "A", handoff: null, answered: false });
  expect(rendered.result.current).toBe(created);
  await rendered.rerender({ sessionId: "B", handoff: null, answered: false });
  await rendered.rerender({ sessionId: "A", handoff: null, answered: false });
  expect(rendered.result.current).toBeNull();
  await rendered.unmount();

  const answered = await renderHook(
    ({ sessionId, handoff, answered: done }: Props) =>
      useCreationHandoffSeed(sessionId, handoff, done),
    { sessionId: "A", handoff: created as Seed | null, answered: false },
  );
  await answered.rerender({ sessionId: "A", handoff: null, answered: true });
  expect(answered.result.current).toBeNull();
  await answered.rerender({ sessionId: "A", handoff: null, answered: false });
  expect(answered.result.current).toBeNull();
  await answered.unmount();
});
