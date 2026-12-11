import { expect, test } from "bun:test";
import { listenForUnauthorized, noteUnauthorized, watchUnauthorized } from "./unauthorized-fetch";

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
