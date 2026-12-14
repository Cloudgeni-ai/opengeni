import { describe, expect, test } from "bun:test";

import { createNewestWins } from "./newest-wins";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe("createNewestWins", () => {
  test("an older load that finishes last hands over to the newer one", async () => {
    const start = createNewestWins<string>();
    const writes: string[] = [];
    const load = (read: Promise<string>) =>
      start(async (newer) => {
        const value = await read;
        const handOver = newer();
        if (handOver) return await handOver;
        writes.push(value);
        return value;
      });
    const older = deferred<string>();
    const newerRead = deferred<string>();
    const first = load(older.promise);
    const second = load(newerRead.promise);
    newerRead.resolve("new");
    expect(await second).toBe("new");
    older.resolve("old");
    expect(await first).toBe("new");
    expect(writes).toEqual(["new"]);
  });

  test("a lone load writes its own result", async () => {
    const start = createNewestWins<number>();
    expect(await start(async (newer) => newer() ?? 1)).toBe(1);
  });
});
