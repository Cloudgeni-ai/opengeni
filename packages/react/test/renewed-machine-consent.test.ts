import { expect, test } from "bun:test";
import { personalMachineUseIntent, renewedMachineConsent } from "../src/machine-request-model";

test("an ordinary message renews the machine's consent, but never undoes turning it off", () => {
  const consent = personalMachineUseIntent({ visibility: "workspace", authorityEpoch: 3 });
  expect(consent).toBeDefined();
  expect(renewedMachineConsent(consent, null)).toBe(consent!);
  // An older server doesn't say, and refuses the mark.
  expect(renewedMachineConsent(consent, {})).toBe(consent!);
  // Off or not: the list may be older than the switch, so the server decides.
  for (const turnedOffHere of [false, true]) {
    expect(renewedMachineConsent(consent, { turnedOffHere })).toEqual({
      ...consent!,
      renewal: true,
    });
  }
  expect(renewedMachineConsent(undefined, { turnedOffHere: false })).toBeUndefined();
});
