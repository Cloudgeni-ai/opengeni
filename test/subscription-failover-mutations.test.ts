import { describe, expect, test } from "bun:test";
import { mutationDrift, mutations } from "../scripts/subscription-failover-mutations";

describe("subscription failover mutations", () => {
  for (const mutation of mutations)
    test(`${mutation.id} still changes the code and names a test`, async () => {
      expect(await mutationDrift(mutation)).toBeNull();
    });
});
