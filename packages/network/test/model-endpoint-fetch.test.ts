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

const refused = () =>
  Object.assign(new TypeError("fetch failed"), {
    cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }),
  });

/**
 * Run one request through modelEndpointFetch and record each address set it
 * was pinned to. Only addresses in `listening` answer (all of them by default).
 */
async function dial(
  url: string,
  settings: OutboundNetworkSettings,
  options: {
    inContainer?: boolean;
    dnsLookup?: DnsLookup;
    listening?: string[];
    fail?: unknown;
    init?: RequestInit;
  } = {},
) {
  const attempts: (readonly DnsAddress[])[] = [];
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
      attempts.push(addresses);
      return { close: () => {}, destroy: () => {} };
    },
    fetchImpl: async (input) => {
      requested = String(input);
      if (options.fail) throw options.fail;
      const current = attempts.at(-1)!;
      if (options.listening && !current.some((a) => options.listening!.includes(a.address)))
        throw refused();
      return Response.json({ data: [] });
    },
  })(url, options.init);
  return { response, attempts, pinned: attempts.at(-1), requested };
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
    for (const [url, first] of [
      ["http://localhost:11434/v1/models", ["127.0.0.1", "::1"]],
      ["http://ollama.localhost:11434/v1/models", ["127.0.0.1", "::1"]],
      ["http://127.0.0.3:11434/v1/models", ["127.0.0.3"]],
      ["http://[::1]:11434/v1/models", ["::1"]],
      ["http://[::ffff:127.0.0.1]:11434/v1/models", ["::ffff:7f00:1"]],
      ["http://0.0.0.0:11434/v1/models", ["0.0.0.0"]],
    ] as const) {
      const { attempts, requested } = await dial(url, singleNode, { listening: ["10.0.0.7"] });
      // Loopback first (nothing answers in the pod), then the node.
      expect(attempts.map((set) => set.map((entry) => entry.address))).toEqual([
        [...first],
        ["10.0.0.7"],
      ]);
      expect(requested).toBe(url);
    }
    // A LAN address is dialed as it is.
    const lan = await dial("http://192.168.1.20:11434/v1/models", singleNode);
    expect(lan.attempts).toEqual([[{ address: "192.168.1.20", family: 4 }]]);
  });

  test("a model server inside the container (a sidecar) still answers localhost", async () => {
    const { attempts } = await dial("http://localhost:11434/v1/models", singleNode);
    expect(attempts).toEqual([
      [
        { address: "127.0.0.1", family: 4 },
        { address: "::1", family: 6 },
      ],
    ]);
  });

  test("a streamed body that can't be sent twice goes straight to the computer", async () => {
    const { attempts } = await dial("http://localhost:11434/v1/chat/completions", singleNode, {
      init: { method: "POST", body: new ReadableStream(), duplex: "half" } as RequestInit,
    });
    expect(attempts).toEqual([[{ address: "10.0.0.7", family: 4 }]]);
  });

  test("a localhost URL on Opengeni's own port goes straight to the computer", async () => {
    const withPorts = { ...singleNode, apiPort: 8000, workerHttpPort: 8001 };
    const { attempts } = await dial("http://localhost:8000/v1/models", withPorts);
    expect(attempts).toEqual([[{ address: "10.0.0.7", family: 4 }]]);
    const error = await dial("http://localhost:8001/v1/models", withPorts, {
      listening: [],
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(LocalhostRerouteUnreachableError);
    expect((error as Error).message).not.toContain("on localhost");
    // Other ports still try the container first.
    expect((await dial("http://localhost:11434/v1/models", withPorts)).attempts).toHaveLength(1);
    expect((await dial("http://localhost:11434/v1/models", withPorts)).pinned).toContainEqual({
      address: "127.0.0.1",
      family: 4,
    });
  });

  test("the computer's address is looked up only when loopback doesn't answer", async () => {
    const lookups: string[] = [];
    const dnsLookup: DnsLookup = async (host) => {
      lookups.push(host);
      return [{ address: "172.17.0.1", family: 4 }];
    };
    const local = { ...hosted, environment: "local" };
    await dial("http://localhost:11434/v1/models", local, { inContainer: true, dnsLookup });
    expect(lookups).toEqual([]);
    const { pinned } = await dial("http://localhost:11434/v1/models", local, {
      inContainer: true,
      dnsLookup,
      listening: ["172.17.0.1"],
    });
    expect(lookups).toEqual(["host.docker.internal"]);
    expect(pinned).toEqual([{ address: "172.17.0.1", family: 4 }]);
  });

  test("a Request with a body is tried on loopback first and sent whole to the computer", async () => {
    const bodies: string[] = [];
    let attempt = 0;
    const response = await modelEndpointFetch(singleNode, {
      inContainer: false,
      agentFactory: () => ({ close: () => {}, destroy: () => {} }),
      fetchImpl: async (input) => {
        bodies.push(await (input as Request).text());
        if (attempt++ === 0) throw refused();
        return Response.json({ ok: true });
      },
    })(new Request("http://localhost:11434/v1/chat/completions", { method: "POST", body: "{}" }));
    expect(await response.json()).toEqual({ ok: true });
    expect(bodies).toEqual(["{}", "{}"]);
  });

  test("a Happy Eyeballs AggregateError of refused connections counts as nothing answering", async () => {
    const aggregate = Object.assign(new TypeError("fetch failed"), {
      cause: Object.assign(new AggregateError([refused().cause, refused().cause]), {
        code: undefined,
      }),
    });
    let attempt = 0;
    const response = await modelEndpointFetch(singleNode, {
      agentFactory: () => ({ close: () => {}, destroy: () => {} }),
      fetchImpl: async () => {
        if (attempt++ === 0) throw aggregate;
        return Response.json({ ok: true });
      },
    })("http://localhost:11434/v1/models");
    expect(await response.json()).toEqual({ ok: true });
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
          listening: ["192.168.65.254"],
        })
      ).pinned,
    ).toEqual([{ address: "192.168.65.254", family: 4 }]);
    // Without it (Linux without host-gateway), localhost stays on loopback.
    expect(
      (await dial("http://localhost:11434/v1/models", local, { inContainer: true })).attempts,
    ).toEqual([
      [
        { address: "127.0.0.1", family: 4 },
        { address: "::1", family: 6 },
      ],
    ]);
    // Outside a container, localhost is the computer itself.
    expect(
      (await dial("http://localhost:11434/v1/models", local, { dnsLookup: dockerDesktop }))
        .attempts,
    ).toEqual([[{ address: "127.0.0.1", family: 4 }]]);
    expect(modelEndpointLocalhostReroute(local, false)).toBeUndefined();
  });

  test("without a way to the computer, nothing answering says so instead of a generic error", async () => {
    const local = { ...hosted, environment: "local" };
    // Docker Engine without host-gateway, and a wildcard search domain
    // answering host.docker.internal with a public address.
    for (const dnsLookup of [
      undefined,
      (async () => [{ address: "93.184.216.34", family: 4 }]) as DnsLookup,
    ]) {
      const error = await dial("http://localhost:11434/v1/models", local, {
        inContainer: true,
        listening: [],
        ...(dnsLookup ? { dnsLookup } : {}),
      }).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(LocalhostRerouteUnreachableError);
      expect(error).toMatchObject({ host: "host.docker.internal", hostFound: false });
    }
  });

  test("an operator-approved host alone never reroutes localhost", async () => {
    const approvedOnly: OutboundNetworkSettings = {
      ...hosted,
      integrationsPrivateNetworkAllowedHosts: ["localhost:11434"],
      modelEndpointsLocalhostAddress: "10.0.0.7",
    };
    const { attempts } = await dial("https://localhost:11434/v1/models", approvedOnly, {
      inContainer: true,
    });
    expect(attempts).toEqual([[{ address: "127.0.0.1", family: 4 }]]);
  });

  test("model endpoints alone never reach link-local or cloud metadata addresses", async () => {
    const metadata: DnsLookup = async () => [{ address: "169.254.169.254", family: 4 }];
    for (const url of [
      "http://169.254.169.254/latest/meta-data",
      "http://[fe80::1]/v1/models",
      "http://[fd00:ec2::254]/v1/models",
      "http://100.100.100.200/v1/models",
      "http://[::ffff:169.254.169.254]/v1/models",
      "http://[64:ff9b::a9fe:a9fe]/v1/models",
      "http://[2002:a9fe:a9fe::1]/v1/models",
      "http://[fd20:ce::254]/computeMetadata/v1",
      "http://[fd00:c1::a9fe:a9fe]/opc/v2",
    ])
      await expect(dial(url, singleNode)).rejects.toMatchObject({
        reason: "private_or_special_use",
      });
    await expect(
      dial("http://metadata.google.internal/v1/models", singleNode, { dnsLookup: metadata }),
    ).rejects.toMatchObject({ reason: "private_or_special_use" });
    // Where every integration may reach private targets, model endpoints follow that setting.
    const everywhere = { ...hosted, integrationsAllowPrivateNetworkTargets: true };
    expect((await dial("http://169.254.169.254/v1/models", everywhere)).attempts).toEqual([
      [{ address: "169.254.169.254", family: 4 }],
    ]);
  });

  test("says where it looked when nothing answers in the container or on the computer", async () => {
    const error = await dial("http://localhost:11434/v1/models", singleNode, {
      listening: [],
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(LocalhostRerouteUnreachableError);
    expect(error).toMatchObject({ host: "10.0.0.7", port: "11434" });
    // Other failures, and failures on a URL that wasn't rerouted, are unchanged.
    const failure = refused();
    const plain = await dial("http://192.168.1.20:11434/v1/models", singleNode, {
      fail: failure,
    }).catch((caught: unknown) => caught);
    expect(plain).toBe(failure);
    const http = Object.assign(new Error("bad gateway"), { code: "UND_ERR_SOCKET" });
    const other = await dial("http://localhost:11434/v1/models", singleNode, {
      fail: http,
    }).catch((caught: unknown) => caught);
    expect(other).toBe(http);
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
