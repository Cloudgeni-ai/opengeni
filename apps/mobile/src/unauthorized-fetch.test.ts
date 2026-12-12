import { expect, test } from "bun:test";
import {
  RECHECK_EVERY_MS,
  listenForUnauthorized,
  noteUnauthorized,
  unauthorizedRechecks,
  watchUnauthorized,
} from "./unauthorized-fetch";

test("only a 401 answer reports that the sign-in may have ended", async () => {
  let reported = 0;
  const answers = [200, 401, 403, 500];
  const fetch = watchUnauthorized(
    async () => ({ status: answers.shift()! }),
    () => {
      reported += 1;
    },
  );
  const statuses = [];
  for (let call = 0; call < 4; call += 1) statuses.push((await fetch("https://x")).status);
  expect(statuses).toEqual([200, 401, 403, 500]);
  expect(reported).toBe(1);
});

test("401 notices reach listeners until they stop listening", () => {
  const heard: string[] = [];
  const stop = listenForUnauthorized((baseUrl) => heard.push(baseUrl));
  noteUnauthorized("https://a");
  stop();
  noteUnauthorized("https://b");
  expect(heard).toEqual(["https://a"]);
});

test("a 401 re-checks the account at most every 10 s, and only for its own server", () => {
  let clock = 0;
  const watcher = unauthorizedRechecks("https://a", () => clock);
  expect(watcher.heard("https://a")).toBe(true);
  expect(watcher.heard("https://b")).toBe(false);
  clock += RECHECK_EVERY_MS - 1;
  expect(watcher.heard("https://a")).toBe(false);
  clock += 1;
  expect(watcher.heard("https://a")).toBe(true);
});

test("a check whose own 401 comes after the throttle starts no new check, so it signs out", async () => {
  let clock = 0;
  let rechecks = 0;
  const watcher = unauthorizedRechecks("https://a", () => clock);
  const heard = () => {
    if (watcher.heard("https://a")) rechecks += 1;
  };
  // The first check of the account, answered 401 only after the throttle.
  let answer: (value: { status: number }) => void = () => {};
  const answered = new Promise<{ status: number }>((resolve) => (answer = resolve));
  const fetch = watchUnauthorized(() => answered, heard);
  const check = watcher.checking(fetch("https://a/access"));
  clock += RECHECK_EVERY_MS * 3;
  answer({ status: 401 });
  expect((await check).status).toBe(401);
  expect(rechecks).toBe(0);
  // Once the check is done, another screen's 401 re-checks again.
  heard();
  expect(rechecks).toBe(1);
});
