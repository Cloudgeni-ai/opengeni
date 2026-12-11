import { describe, expect, test } from "bun:test";
import { getSettings } from "../src";

const env = "OPENGENI_INTEGRATIONS_PRIVATE_NETWORK_ALLOWED_HOSTS";

describe("operator private-network hosts", () => {
  test("defaults to no exceptions and leaves the global bypass disabled", () => {
    const settings = getSettings({});
    expect(settings.integrationsPrivateNetworkAllowedHosts).toEqual([]);
    expect(settings.integrationsAllowPrivateNetworkTargets).toBe(false);
    expect(getSettings({ [env]: "  " }).integrationsPrivateNetworkAllowedHosts).toEqual([]);
  });

  test("model endpoints alone can be allowed private addresses and a localhost address", () => {
    const settings = getSettings({});
    expect(settings.modelEndpointsAllowPrivateNetworkTargets).toBe(false);
    expect(settings.modelEndpointsLocalhostAddress).toBeUndefined();
    const local = getSettings({
      OPENGENI_MODEL_ENDPOINTS_ALLOW_PRIVATE_NETWORK_TARGETS: "true",
      OPENGENI_MODEL_ENDPOINTS_LOCALHOST_ADDRESS: " 10.0.0.7 ",
    });
    expect(local.modelEndpointsAllowPrivateNetworkTargets).toBe(true);
    expect(local.modelEndpointsLocalhostAddress).toBe("10.0.0.7");
    expect(local.integrationsAllowPrivateNetworkTargets).toBe(false);
    for (const address of ["host.docker.internal", "fd00::1", "[fd00::1]"])
      expect(
        getSettings({ OPENGENI_MODEL_ENDPOINTS_LOCALHOST_ADDRESS: address })
          .modelEndpointsLocalhostAddress,
      ).toBe(address);
    for (const address of ["10.0.0.7:11434", "http://10.0.0.7", "host/path"])
      expect(() => getSettings({ OPENGENI_MODEL_ENDPOINTS_LOCALHOST_ADDRESS: address })).toThrow(
        "hostname or IP address",
      );
  });

  test("parses a comma-separated list of exact hosts and optional ports", () => {
    expect(
      getSettings({ [env]: " ADMIN-API.example.com:443, auth.example.com.:8443, example.com " })
        .integrationsPrivateNetworkAllowedHosts,
    ).toEqual(["admin-api.example.com:443", "auth.example.com.:8443", "example.com"]);
  });

  test.each([
    "*.example.com",
    ".example.com",
    "example.com/path",
    "https://example.com",
    "user@example.com",
    "example.com?query",
    "example.com#fragment",
    "example.com:",
    "example.com:0",
    "example.com:65536",
    "example.com:443:8443",
    "example.com:abc",
    "10.0.0.0/8",
    "[::1]",
    "example..com",
    "-example.com",
    "example.com\\evil",
  ])("rejects non-exact or malformed entry %s", (entry) => {
    expect(() => getSettings({ [env]: entry })).toThrow();
  });
});
