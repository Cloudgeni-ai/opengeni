import { expect, spyOn, test } from "bun:test";
import { OpenGeniApiError } from "@opengeni/sdk";

import { DecisionStackStore, type DecisionCardStorage } from "../../decision-cards-model";
import { createDecisionCardsFixture } from "../../testing/decision-cards-fixture";
import { DecisionCardsGate } from "./decision-cards-gate";

const memory = (
  kept: Record<string, string> = {},
): DecisionCardStorage & { kept: typeof kept } => ({
  kept,
  getItem: (key) => kept[key] ?? null,
  setItem: (key, value) => void (kept[key] = value),
  removeItem: (key) => void delete kept[key],
});

const ENABLED = "opengeni:decision-cards:enabled:user:a";

function gate(
  read: () => Promise<boolean>,
  storage = memory(),
  load = async () => DecisionStackStore,
) {
  const { client } = createDecisionCardsFixture({ scenario: "stack", pictures: {} });
  const seen = { asked: 0, loaded: 0 };
  const listDecisionCards: typeof client.listDecisionCards = async (query) => {
    seen.asked += 1;
    const enabled = await read();
    const response = await client.listDecisionCards(query);
    return enabled ? response : { ...response, enabled: false, cards: [] };
  };
  const made = new DecisionCardsGate(
    { client: { ...client, listDecisionCards }, subjectId: "user:a", storage },
    () => {
      seen.loaded += 1;
      return load();
    },
  );
  return { gate: made, seen, storage };
}

test("without cards the stack's code is never loaded, and the server is asked now and then", async () => {
  const { gate: cards, seen, storage } = gate(async () => false);
  await cards.read(false);
  expect(seen).toEqual({ asked: 1, loaded: 0 });
  expect(cards.getSnapshot()).toBeNull();
  expect(cards.enabled).toBe(false);
  expect(storage.kept[ENABLED]).toBe("0");
  await cards.read(false);
  expect(seen.asked).toBe(1);
  const now = spyOn(Date, "now").mockReturnValue(Date.now() + 6 * 60_000);
  try {
    await cards.read(false);
    expect(seen.asked).toBe(2);
  } finally {
    now.mockRestore();
  }
  // A hint that something changed asks at once.
  await cards.read(true);
  expect(seen).toEqual({ asked: 3, loaded: 0 });
});

test("cards turned on load the stack, and whoever watches hears of it", async () => {
  let on = false;
  const { gate: cards, seen } = gate(async () => on);
  let heard = 0;
  cards.subscribe(() => (heard += 1));
  await cards.read(false);
  expect(heard).toBe(0);
  on = true;
  await cards.read(true);
  expect(seen.loaded).toBe(1);
  expect(cards.enabled).toBe(true);
  expect(cards.getSnapshot()!.waiting.length).toBeGreaterThan(0);
  expect(heard).toBeGreaterThan(0);
  cards.stop();
});

test("cards turned on while the server was being asked are asked about once more", async () => {
  const answers: ((on: boolean) => void)[] = [];
  const { gate: cards, seen } = gate(() => new Promise((resolve) => answers.push(resolve)));
  const reading = cards.read(false);
  // Turned on now: the answer on its way is from before. Several hints ask once.
  void cards.read(true);
  void cards.read(true);
  expect(seen.asked).toBe(1);
  const asked = async (times: number) => {
    while (seen.asked < times) await Bun.sleep(1);
    expect(seen.asked).toBe(times);
  };
  answers.shift()!(false);
  await asked(2);
  answers.shift()!(true);
  await asked(3);
  // The stack's own first read.
  answers.shift()!(true);
  await reading;
  expect(cards.enabled).toBe(true);
  expect(cards.getSnapshot()!.waiting.length).toBeGreaterThan(0);
  cards.stop();
  // A routine check during another asks nothing more.
  const quiet = gate(async () => false);
  await Promise.all([quiet.gate.read(false), quiet.gate.read(false)]);
  expect(quiet.seen.asked).toBe(1);
});

test("a person who had cards gets the stack without being asked about first", async () => {
  const { gate: cards, seen } = gate(async () => true, memory({ [ENABLED]: "1" }));
  expect(cards.enabled).toBe(true);
  await cards.read(false);
  expect(seen).toEqual({ asked: 1, loaded: 1 });
  cards.stop();
});

test("an answer that hasn't gone out loads the stack, also where cards are off since", async () => {
  const unsent = JSON.stringify({ version: 1, moves: [] });
  const storage = memory({ [ENABLED]: "0", "opengeni:decision-cards:unsent:user:a": unsent });
  const { gate: cards, seen } = gate(async () => false, storage);
  await cards.read(false);
  expect(seen.loaded).toBe(1);
  cards.stop();
});

test("a page that brought the stack's code has it at once, and it is read once", async () => {
  const { gate: cards, seen } = gate(async () => true);
  const store = cards.open(DecisionStackStore);
  expect(cards.open(DecisionStackStore)).toBe(store);
  expect(cards.unread).toBe(true);
  await cards.read(false);
  expect(cards.unread).toBe(false);
  expect(seen).toEqual({ asked: 1, loaded: 0 });
  cards.stop();
});

test("a failed question or a failed load is tried again at the next read", async () => {
  let answer = async (): Promise<boolean> => {
    throw new OpenGeniApiError(503, "{}");
  };
  let load = async (): Promise<typeof DecisionStackStore> => {
    throw new Error("offline");
  };
  const {
    gate: cards,
    seen,
    storage,
  } = gate(
    () => answer(),
    memory(),
    () => load(),
  );
  await cards.read(false);
  expect(storage.kept[ENABLED]).toBeUndefined();
  answer = async () => true;
  await cards.read(false);
  expect(seen).toEqual({ asked: 2, loaded: 1 });
  expect(cards.store).toBeNull();
  load = async () => DecisionStackStore;
  await cards.read(false);
  expect(cards.store).not.toBeNull();
  cards.stop();
});

test("a server from before decision cards has none", async () => {
  const { gate: cards, seen } = gate(async () => {
    throw new OpenGeniApiError(404, "{}");
  });
  await cards.read(false);
  await cards.read(false);
  expect(seen).toEqual({ asked: 1, loaded: 0 });
});

test("a session that ended while the code was on its way opens nothing", async () => {
  const { gate: cards } = gate(
    async () => true,
    memory(),
    async () => {
      cards.stop();
      return DecisionStackStore;
    },
  );
  await cards.read(false);
  expect(cards.store).toBeNull();
});

test("the stack is of the workspace the person is in, until they choose all of them", async () => {
  const ALL = "opengeni:decision-cards:all-workspaces:user:a";
  const first = gate(async () => true);
  // Said before the stack's code is there.
  first.gate.enter("fixture-home");
  await first.gate.read(false);
  const only = () => first.gate.getSnapshot()?.only;
  expect(only()).toBe("fixture-home");
  first.gate.enter("fixture");
  expect(only()).toBe("fixture");
  // Another one is only for now.
  first.gate.pick("fixture-club");
  expect(only()).toBe("fixture-club");
  // Said again by another part of the app: they haven't moved.
  first.gate.enter("fixture");
  expect(only()).toBe("fixture-club");
  first.gate.back();
  expect(only()).toBe("fixture");

  first.gate.pick(null);
  expect(first.storage.kept[ALL]).toBe("1");
  first.gate.pick("fixture-club");
  first.gate.enter("fixture-home");
  expect(only()).toBeNull();
  first.gate.stop();

  // The same person on the same device, after a reload.
  const later = gate(async () => true, first.storage);
  later.gate.enter("fixture");
  await later.gate.read(false);
  expect(later.gate.getSnapshot()?.only).toBeNull();
  later.gate.pick("fixture");
  expect(later.gate.getSnapshot()?.only).toBe("fixture");
  expect(later.storage.kept[ALL]).toBeUndefined();
  later.gate.stop();
});

test("an app that never says where the person is shows every workspace", async () => {
  const { gate: cards } = gate(async () => true);
  await cards.read(false);
  expect(cards.getSnapshot()?.only).toBeNull();
  cards.stop();
});
