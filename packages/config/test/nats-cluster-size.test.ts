import { describe, expect, test } from "bun:test";
import { getSettings } from "../src";

describe("NATS cluster size", () => {
  test("is unset by default, for a single server", () => {
    expect(getSettings({}).natsClusterSize).toBeUndefined();
    expect(getSettings({ OPENGENI_NATS_CLUSTER_SIZE: " " }).natsClusterSize).toBeUndefined();
  });

  test("reads a positive integer", () => {
    expect(getSettings({ OPENGENI_NATS_CLUSTER_SIZE: "3" }).natsClusterSize).toBe(3);
  });

  test.each(["0", "-1", "1.5", "abc"])("rejects %s", (value) => {
    expect(() => getSettings({ OPENGENI_NATS_CLUSTER_SIZE: value })).toThrow();
  });
});
