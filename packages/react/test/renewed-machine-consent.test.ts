import { expect, test } from "bun:test";
import { personalMachineUseIntent, renewedMachineConsent } from "../src/machine-request-model";

test("an ordinary message renews the machine's consent, but never undoes turning it off", () => {
  const consent = personalMachineUseIntent({ visibility: "workspace", authorityEpoch: 3 });
  expect(consent).toBeDefined();
  expect(renewedMachineConsent(consent, null)).toBe(consent!);
  // A server that doesn't say, and one that says it is on.
  expect(renewedMachineConsent(consent, {})).toBe(consent!);
  expect(renewedMachineConsent(consent, { turnedOffHere: false })).toBe(consent!);
  expect(renewedMachineConsent(consent, { turnedOffHere: true })).toBeUndefined();
});
