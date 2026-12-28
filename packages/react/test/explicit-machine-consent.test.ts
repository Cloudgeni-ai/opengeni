import { expect, test } from "bun:test";
import { explicitMachineConsent, personalMachineUseIntent } from "../src/machine-request-model";

test("only an explicit Allow says so, and only to a server that knows the mark", () => {
  const consent = personalMachineUseIntent({ visibility: "workspace", authorityEpoch: 3 })!;
  // What an ordinary message carries.
  expect(consent).not.toHaveProperty("explicitAllow");
  for (const turnedOffHere of [false, true]) {
    expect(explicitMachineConsent(consent, { turnedOffHere })).toEqual({
      ...consent,
      explicitAllow: true,
    });
  }
  // An older server doesn't say whether the machine is off, and refuses the mark.
  expect(explicitMachineConsent(consent, {})).toBe(consent);
  expect(explicitMachineConsent(consent, null)).toBe(consent);
});
