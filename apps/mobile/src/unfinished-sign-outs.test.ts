import { afterEach, expect, setSystemTime, test } from "bun:test";
import { createUnfinishedSignOuts } from "./unfinished-sign-outs";

const KEY = "opengeni.sign-outs.v1";
const DAY = 24 * 60 * 60 * 1000;
afterEach(() => void setSystemTime());

function fixture(answer: (token: string) => Promise<unknown> = async () => undefined) {
  const saved = new Map<string, string>();
  const state = { locked: false, answer };
  const asked: string[] = [];
  const signOuts = createUnfinishedSignOuts({
    storage: {
      get: async (key) => {
        if (state.locked) throw new Error("locked");
        return saved.get(key) ?? null;
      },
      set: async (key, value) => void saved.set(key, value),
      remove: async (key) => void saved.delete(key),
    },
    endSession: async (baseUrl, token) => {
      asked.push(`${baseUrl} ${token}`);
      await state.answer(token);
    },
    waitMs: 20,
  });
  const waiting = () =>
    (JSON.parse(saved.get(KEY) ?? "[]") as { token: string }[]).map((entry) => entry.token);
  return { signOuts, saved, state, asked, waiting };
}
const offline = async () => {
  throw new Error("offline");
};

test("each sign-out is told to its own server and forgotten once that worked", async () => {
  const { signOuts, asked, saved } = fixture();
  await Promise.all([signOuts.keep("https://a", "one"), signOuts.keep("https://b", "two")]);
  await signOuts.finish();
  expect(asked.sort()).toEqual(["https://a one", "https://b two"]);
  expect(saved.size).toBe(0);
  await signOuts.finish();
  expect(asked).toHaveLength(2);
});

test("one server that fails or never answers doesn't hold up another", async () => {
  const { signOuts, waiting } = fixture((token) =>
    token === "silent"
      ? new Promise(() => {})
      : token === "failing"
        ? offline()
        : Promise.resolve(),
  );
  await signOuts.keep("https://a", "silent");
  await signOuts.keep("https://b", "failing");
  await signOuts.keep("https://c", "fine");
  await signOuts.finish();
  expect(waiting()).toEqual(["silent", "failing"]);
});

test("a sign-out saved while others are being told is kept and told too", async () => {
  let release: () => void = () => undefined;
  const { signOuts, asked, state, saved } = fixture(
    () => new Promise<void>((resolve) => (release = resolve)),
  );
  await signOuts.keep("https://a", "one");
  const first = signOuts.finish();
  while (asked.length === 0) await Bun.sleep(1);
  await signOuts.keep("https://a", "two");
  state.answer = async () => undefined;
  const second = signOuts.finish();
  release();
  await Promise.all([first, second]);
  expect(asked).toEqual(["https://a one", "https://a two"]);
  expect(saved.size).toBe(0);
});

test("a sign-out is dropped unsent once its session has expired", async () => {
  for (const days of [7, -7]) {
    const { signOuts, asked, saved, state, waiting } = fixture(offline);
    const signedOutAt = Date.now();
    setSystemTime(signedOutAt);
    await signOuts.keep("https://a", "one");
    setSystemTime(signedOutAt + 6 * DAY);
    await signOuts.finish();
    expect(asked).toHaveLength(1);
    expect(waiting()).toEqual(["one"]);
    state.answer = async () => undefined;
    setSystemTime(signedOutAt + days * DAY);
    await signOuts.finish();
    expect(asked).toHaveLength(1);
    expect(saved.size).toBe(0);
    setSystemTime();
  }
});

test("storage that can't be read now is never written over, and works later", async () => {
  const { signOuts, asked, state, waiting } = fixture();
  await signOuts.keep("https://a", "one");
  state.locked = true;
  await expect(signOuts.keep("https://a", "two")).rejects.toThrow("locked");
  await signOuts.finish();
  expect(asked).toEqual([]);
  expect(waiting()).toEqual(["one"]);
  state.locked = false;
  await signOuts.finish();
  expect(asked).toEqual(["https://a one"]);
});

test("damaged storage doesn't stop later sign-outs", async () => {
  const { signOuts, asked, saved } = fixture();
  for (const damaged of ["{", "{}", '[null,{"token":1}]']) {
    saved.set(KEY, damaged);
    await signOuts.keep("https://a", "one");
    await signOuts.finish();
    expect(saved.size).toBe(0);
  }
  expect(asked).toHaveLength(3);
});
