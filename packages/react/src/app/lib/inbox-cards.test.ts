import { afterEach, expect, spyOn, test } from "bun:test";
import { OpenGeniApiError } from "@opengeni/sdk";

import {
  createDecisionCardsFixture,
  DECISION_CARDS_FIXTURE_SUBJECT as subjectId,
} from "../../testing/decision-cards-fixture";
import { InboxCardsLoader } from "./inbox-cards";

const UNSENT = `opengeni:decision-cards:unsent:${subjectId}`;
const DRAFTS = `opengeni:decision-cards:drafts:${subjectId}`;
const ENABLED = `opengeni:decision-cards:enabled:${subjectId}`;

const started: InboxCardsLoader[] = [];
afterEach(() => {
  for (const loader of started.splice(0)) loader.stop();
});

function setup(options: { enabled?: boolean; kept?: Record<string, string> } = {}) {
  const fixture = createDecisionCardsFixture({ pictures: { "usage-a": "a", "usage-b": "b" } });
  const kept = new Map(Object.entries(options.kept ?? {}));
  const server = {
    enabled: options.enabled ?? true,
    reads: 0,
    /** Set to hold an answer back until it is called. */
    hold: null as Promise<void> | null,
    error: null as unknown,
  };
  const loader = new InboxCardsLoader({
    subjectId,
    client: {
      ...fixture.client,
      listDecisionCards: async () => {
        server.reads += 1;
        const { enabled, hold, error } = server;
        await hold;
        if (error) throw error;
        return enabled ? await fixture.client.listDecisionCards() : { enabled: false, cards: [] };
      },
    },
    storage: {
      getItem: (key) => kept.get(key) ?? null,
      setItem: (key, value) => void kept.set(key, value),
      removeItem: (key) => void kept.delete(key),
    },
  });
  started.push(loader);
  return { ...fixture, kept, loader, server };
}

async function until(what: () => boolean) {
  for (let tries = 0; tries < 400 && !what(); tries += 1) await Bun.sleep(5);
  expect(what()).toBe(true);
}

test("someone without cards never gets the stack, and is asked about again now and then", async () => {
  const { loader, server } = setup({ enabled: false });
  await loader.read(false);
  expect(loader.getSnapshot()).toEqual({ store: null, stack: null, coming: false });
  const start = Date.now();
  const now = spyOn(Date, "now").mockReturnValue(start + 60_000);
  try {
    await loader.read(false);
    expect(server.reads).toBe(1);
    now.mockReturnValue(start + 6 * 60_000);
    await loader.read(false);
    expect(server.reads).toBe(2);
    await loader.read(true);
    expect(server.reads).toBe(3);
  } finally {
    now.mockRestore();
  }
  expect(loader.getSnapshot().store).toBeNull();
});

test("someone with cards gets them with one read, and the next start knows", async () => {
  const { loader, server, kept } = setup();
  expect(loader.getSnapshot().coming).toBe(false);
  const seen: boolean[] = [];
  loader.subscribe(() => seen.push(loader.getSnapshot().stack?.loaded === true));
  await loader.read(false);
  await until(() => loader.getSnapshot().stack?.loaded === true);
  expect(server.reads).toBe(1);
  expect(seen.at(-1)).toBe(true);
  expect(loader.getSnapshot().stack?.waiting.length).toBeGreaterThan(0);
  expect(kept.get(ENABLED)).toBe("1");
  await loader.read(true);
  expect(server.reads).toBe(2);
});

test("a device that knows of cards says that they are coming, and doesn't ask first", async () => {
  const { loader, server } = setup({ kept: { [ENABLED]: "1" } });
  expect(loader.getSnapshot()).toEqual({ store: null, stack: null, coming: true });
  await loader.read(false);
  expect(loader.getSnapshot()).toMatchObject({ coming: false, stack: { enabled: true } });
  await until(() => loader.getSnapshot().stack?.loaded === true);
  expect(server.reads).toBe(1);
});

test("an answer an earlier run never sent goes out, also when cards are off by now", async () => {
  const { loader, answers } = setup({
    enabled: false,
    kept: {
      [ENABLED]: "0",
      [UNSENT]: JSON.stringify({
        version: 1,
        moves: [
          {
            id: "11111111-1111-4111-8111-111111111111",
            workspaceId: "fixture",
            cardId: "merge",
            revision: 1,
            move: { kind: "answer", answer: "yes" },
            sendAt: 0,
          },
        ],
      }),
    },
  });
  await loader.read(false);
  await until(() => answers.length === 1);
  expect(answers[0]).toMatchObject({ answer: "yes" });
});

test("words begun on a card bring the stack back", async () => {
  const { loader } = setup({ kept: { [DRAFTS]: JSON.stringify({ merge: "Only after" }) } });
  await loader.read(false);
  expect(loader.getSnapshot().store?.draft("merge")).toBe("Only after");
});

test("cards turned on while the server was being asked show at once", async () => {
  const { loader, server } = setup({ enabled: false });
  const held = Promise.withResolvers<void>();
  server.hold = held.promise;
  const read = loader.read(false);
  server.enabled = true;
  server.hold = null;
  void loader.read(true);
  held.resolve();
  await read;
  await until(() => loader.getSnapshot().stack?.enabled === true);
  expect(server.reads).toBe(2);
});

test("a change while the server was being asked isn't covered by its answer", async () => {
  const { loader, server } = setup();
  const held = Promise.withResolvers<void>();
  server.hold = held.promise;
  const read = loader.read(false);
  server.hold = null;
  void loader.read(true);
  held.resolve();
  await read;
  await until(() => loader.getSnapshot().stack?.loaded === true);
  expect(server.reads).toBe(2);
});

test("a server from before cards has none; one that is down is asked again next time", async () => {
  const { loader, server } = setup();
  server.error = new OpenGeniApiError(503, "down");
  await loader.read(false);
  await loader.read(false);
  expect(server.reads).toBe(2);
  server.error = new OpenGeniApiError(404, "no such route");
  await loader.read(false);
  await loader.read(false);
  expect(server.reads).toBe(3);
  expect(loader.getSnapshot().store).toBeNull();
});

test("signed out while the stack loaded, it never appears", async () => {
  const { loader, server } = setup({ kept: { [ENABLED]: "1" } });
  const read = loader.read(false);
  loader.stop();
  await read;
  expect(loader.getSnapshot().store).toBeNull();
  expect(server.reads).toBe(0);
});
