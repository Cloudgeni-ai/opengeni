import { expect, jest, setSystemTime, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";

import { CountBadge, countBadgeAriaLabel } from "../src/app/components/rail/count-badge";
import { AppBadgesStore } from "../src/app/lib/app-badges";

const badge = (appId: string, count = 1) => ({ appId, count, dot: false, muted: false });

test("reads asked for during a read run once after it, and the last answer wins", async () => {
  let reads = 0;
  const store = new AppBadgesStore(
    { listAppBadges: async () => ({ badges: [badge("a", ++reads)] }) },
    "w",
  );
  const first = store.refresh();
  void store.refresh();
  void store.refresh();
  await first;
  await Bun.sleep(0);
  await store.refresh();
  expect(reads).toBe(3);
  expect(store.snapshot.get("a")?.count).toBe(3);
});

test("a server without app badges is asked again only after a pause", async () => {
  let reads = 0;
  const store = new AppBadgesStore(
    {
      listAppBadges: async () => {
        reads += 1;
        throw Object.assign(new Error("not found"), { status: 404 });
      },
    },
    "w",
  );
  try {
    setSystemTime(new Date("2026-12-04T10:00:00Z"));
    await store.refresh();
    await store.refresh();
    expect(reads).toBe(1);
    expect(store.snapshot.size).toBe(0);
    // A rolling deploy's earlier replica answered: ask again later.
    setSystemTime(new Date("2026-12-04T10:05:01Z"));
    await store.refresh();
    expect(reads).toBe(2);
  } finally {
    setSystemTime();
  }
});

test("a live hint reads again once per revision, not on the first one seen", async () => {
  let reads = 0;
  const store = new AppBadgesStore({ listAppBadges: async () => (reads++, { badges: [] }) }, "w");
  store.noteRevision(1);
  store.noteRevision(1);
  expect(reads).toBe(0);
  store.noteRevision(2);
  store.noteRevision(2);
  await Bun.sleep(0);
  expect(reads).toBe(1);
});

test("an open app marks itself seen again after the interval, unless the person left", () => {
  const hadDocument = "document" in globalThis;
  if (!hadDocument)
    (globalThis as { document?: unknown }).document = { visibilityState: "visible" };
  jest.useFakeTimers();
  try {
    const opens: string[] = [];
    const store = new AppBadgesStore(
      {
        listAppBadges: async () => ({ badges: [] }),
        recordSiteOpened: async (_w, siteId) => void opens.push(siteId),
      },
      "w",
    );
    // a is open in two rows; one of them goes, the app stays open.
    const aRail = store.seenWhileOpen("a");
    store.seenWhileOpen("a");
    const b = store.seenWhileOpen("b");
    store.markSeen("b");
    expect(opens).toEqual(["a", "b"]);
    aRail();
    // The person leaves b before its follow-up: only a records again.
    b();
    jest.advanceTimersByTime(10_000);
    expect(opens).toEqual(["a", "b", "a"]);
    store.retire();
  } finally {
    jest.useRealTimers();
    if (!hadDocument) delete (globalThis as { document?: unknown }).document;
  }
});

test("muting shows at once and is undone when saving fails", async () => {
  let fail = false;
  const store = new AppBadgesStore(
    {
      listAppBadges: async () => ({ badges: [badge("a", 4)] }),
      updateSiteSidebarState: async (_w, _s, request) => {
        if (fail) throw new Error("offline");
        return { badgeMuted: request.badgeMuted };
      },
    },
    "w",
  );
  await store.refresh();
  await store.setMuted("a", true);
  expect(store.snapshot.get("a")?.muted).toBe(true);
  fail = true;
  const saving = store.setMuted("a", false);
  expect(store.snapshot.get("a")?.muted).toBe(false);
  await expect(saving).rejects.toThrow("offline");
  expect(store.snapshot.get("a")?.muted).toBe(true);
});

test("a read that began before a mute was saved does not undo it", async () => {
  let answer: (value: { badges: ReturnType<typeof badge>[] }) => void = () => undefined;
  let reads = 0;
  const store = new AppBadgesStore(
    {
      listAppBadges: () => {
        reads += 1;
        if (reads === 1) return Promise.resolve({ badges: [badge("a", 4)] });
        if (reads === 2) return new Promise((resolve) => (answer = resolve));
        return Promise.resolve({ badges: [{ ...badge("a", 4), muted: true }] });
      },
      updateSiteSidebarState: async (_w, _s, request) => ({ badgeMuted: request.badgeMuted }),
    },
    "w",
  );
  await store.refresh();
  const stale = store.refresh();
  await store.setMuted("a", true);
  answer({ badges: [badge("a", 4)] });
  await stale;
  expect(store.snapshot.get("a")?.muted).toBe(true);
  // A read after the save shows the server's answer again.
  await Bun.sleep(0);
  await store.refresh();
  expect(store.snapshot.get("a")).toMatchObject({ muted: true, count: 4 });
});

test("the badge is the Inbox pill: a count, 99+, a dot, or nothing", () => {
  expect(renderToStaticMarkup(<CountBadge count={0} />)).toBe("");
  expect(renderToStaticMarkup(<CountBadge count={3} />)).toContain(">3<");
  expect(renderToStaticMarkup(<CountBadge count={120} />)).toContain(">99+<");
  expect(renderToStaticMarkup(<CountBadge count={0} dot />)).toContain('data-count-badge="dot"');
  expect(countBadgeAriaLabel("Agent work", 2, true)).toBe("Agent work, 2 waiting");
  expect(countBadgeAriaLabel("Agent work", 0, true)).toBe("Agent work, new changes");
  expect(countBadgeAriaLabel("Agent work", 0, false)).toBe("Agent work");
});
