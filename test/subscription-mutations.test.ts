import { describe, expect, test } from "bun:test";
import { mutationDrift } from "../scripts/source-mutation";
import { mutations as failoverMutations } from "../scripts/subscription-failover-mutations";
import { servingPolicyMutations } from "../scripts/subscription-serving-policy-mutations";

for (const [name, mutations] of [
  ["failover", failoverMutations],
  ["serving policy", servingPolicyMutations],
] as const)
  describe(`subscription ${name} mutations`, () => {
    for (const mutation of mutations)
      test(`${mutation.id} still changes the code and names a test`, async () => {
        expect(await mutationDrift(mutation)).toBeNull();
      });
  });
