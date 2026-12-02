import { describe, expect, test } from "bun:test";
import {
  LocalhostRerouteUnreachableError,
  modelEndpointFetch,
  modelEndpointLocalhostReroute,
  modelEndpointPrivateNetworkAllowed,
  type DnsAddress,
  type DnsLookup,
  type OutboundNetworkSettings,
} from "../src";

const hosted: OutboundNetworkSettings = {
  environment: "production",
  integrationsAllowPrivateNetworkTargets: false,
};
// The single-machine Kubernetes profile: model endpoints only, and localhost
// reaches the node.
const singleNode: OutboundNetworkSettings = {
  environment: "single-node",
  integrationsAllowPrivateNetworkTargets: false,
  modelEndpointsAllowPrivateNetworkTargets: true,
  modelEndpointsLocalhostAddress: "10.0.0.7",
};

/** Run one request through modelEndpointFetch and record where it was pinned. */
async function dial(
  url: string,
  settings: OutboundNetworkSettings,
  options: { inContainer?: boolean; dnsLookup?: DnsLookup; fail?: unknown } = {},
) {
  let pinned: readonly DnsAddress[] | undefined;
  let requested: string | undefined;
  const response = await modelEndpointFetch(settings, {
    inContainer: options.inContainer ?? false,
    dnsLookup:
      options.dnsLookup ??
      (async (host) => {
        if (host === "localhost") return [{ address: "127.0.0.1", family: 4 }];
        throw Object.assign(new Error(`no ${host}`), { code: "ENOTFOUND" });
      }),
    agentFactory: (addresses) => {
      pinned = addresses;
      return { close: () => {}, destroy: () => {} };
    },
    fetchImpl: async (input) => {
      requested = String(input);
      if (options.fail) throw options.fail;
      return Response.json({ data: [] });
    },
  })(url);
  return { response, pinned, requested };
}

describe("model endpoints on local deployments", () => {
  test("only model endpoints, and only where allowed, may use private addresses", () => {
    expect(modelEndpointPrivateNetworkAllowed(hosted)).toBe(false);
    expect(modelEndpointPrivateNetworkAllowed(singleNode)).toBe(true);
    expect(modelEndpointPrivateNetworkAllowed({ ...hosted, environment: "local" })).toBe(true);
    expect(
      modelEndpointPrivateNetworkAllowed({
        ...hosted,
        integrationsAllowPrivateNetworkTargets: true,
      }),
    ).toBe(true);
  });

  test("a hosted deployment still refuses http and localhost, even with an address set", async () => {
    await expect(
      dial("http://localhost:11434/v1/models", {
        ...hosted,
        modelEndpointsLocalhostAddress: "10.0.0.7",
      }),
    ).rejects.toMatchObject({ reason: "https_required" });
    await expect(
      dial("https://localhost:11434/v1/models", hosted, { inContainer: true }),
    ).rejects.toMatchObject({ reason: "private_or_special_use" });
  });

  test("the single-machine profile reaches a localhost model on the node, keeping the URL", async () => {
    for (const url of [
      "http://localhost:11434/v1/models",
      "http://127.0.0.1:11434/v1/models",
      "http://[::1]:11434/v1/models",
    ]) {
      const { pinned, requested } = await dial(url, singleNode);
      expect(pinned).toEqual([{ address: "10.0.0.7", family: 4 }]);
      expect(requested).toBe(url);
    }
    // A LAN address is dialed as it is.
    const lan = await dial("http://192.168.1.20:11434/v1/models", singleNode);
    expect(lan.pinned).toEqual([{ address: "192.168.1.20", family: 4 }]);
  });

  test("in a Docker container, localhost goes to host.docker.internal when it resolves", async () => {
    const local = { ...hosted, environment: "local" };
    const dockerDesktop: DnsLookup = async (host) =>
      host === "host.docker.internal"
        ? [{ address: "192.168.65.254", family: 4 }]
        : [{ address: "127.0.0.1", family: 4 }];
    expect(
      (
        await dial("http://localhost:11434/v1/models", local, {
          inContainer: true,
          dnsLookup: dockerDesktop,
        })
      ).pinned,
    ).toEqual([{ address: "192.168.65.254", family: 4 }]);
    // Without it (Linux without host-gateway), localhost stays on loopback.
    expect(
      (await dial("http://localhost:11434/v1/models", local, { inContainer: true })).pinned,
    ).toEqual([{ address: "127.0.0.1", family: 4 }]);
    // Outside a container, localhost is the computer itself.
    expect(
      (await dial("http://localhost:11434/v1/models", local, { dnsLookup: dockerDesktop })).pinned,
    ).toEqual([{ address: "127.0.0.1", family: 4 }]);
    expect(modelEndpointLocalhostReroute(local, false)).toBeUndefined();
  });

  test("says where it looked when nothing answers on the computer", async () => {
    const refused = Object.assign(new TypeError("fetch failed"), {
      cause: Object.assign(new Error("connect ECONNREFUSED 10.0.0.7:11434"), {
        code: "ECONNREFUSED",
      }),
    });
    const error = await dial("http://localhost:11434/v1/models", singleNode, {
      fail: refused,
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(LocalhostRerouteUnreachableError);
    expect(error).toMatchObject({ host: "10.0.0.7", port: "11434" });
    // Other failures, and failures on a URL that wasn't rerouted, are unchanged.
    const plain = await dial("http://192.168.1.20:11434/v1/models", singleNode, {
      fail: refused,
    }).catch((caught: unknown) => caught);
    expect(plain).toBe(refused);
  });

  test("a real request to localhost or 127.0.0.1 reaches the computer's address, Host unchanged", async () => {
    // 127.0.0.2 stands in for the computer as seen from a container: nothing
    // listens on the URL's own loopback port.
    let server: ReturnType<typeof Bun.serve>;
    try {
      server = Bun.serve({
        hostname: "127.0.0.2",
        port: 0,
        fetch: (request) => Response.json({ host: request.headers.get("host") }),
      });
    } catch {
      return; // No 127.0.0.2 on this host (macOS); Linux CI runs it.
    }
    try {
      const settings = { ...singleNode, modelEndpointsLocalhostAddress: "127.0.0.2" };
      for (const host of ["127.0.0.1", "localhost"]) {
        const url = `http://${host}:${server.port}/v1/models`;
        const response = await modelEndpointFetch(settings, { inContainer: true })(url);
        expect(await response.json()).toEqual({ host: `${host}:${server.port}` });
      }
    } finally {
      server.stop(true);
    }
  });
});
