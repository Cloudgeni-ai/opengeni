import { expect, test } from "bun:test";

import { deterministicUuid } from "../src/deterministic-uuid";

test("derived ids keep the values already stored in databases", () => {
  expect(deterministicUuid("")).toBe("e3b0c442-98fc-5c14-9afb-f4c8996fb924");
  expect(deterministicUuid("opengeni:session-realtime-delegation-terminal:turn-1")).toBe(
    "b63df99e-4f83-51ca-b89a-9ffeebcc5117",
  );
  expect(deterministicUuid("é-ø-🙂")).toBe("5c569cbd-e0c2-54ba-b38c-49cbe1d6a5f0");
});
