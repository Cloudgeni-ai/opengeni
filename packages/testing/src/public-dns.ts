import { mock } from "bun:test";
import * as dnsPromises from "node:dns/promises";

/** A fixed public address, so the outbound destination policy accepts it. */
const PUBLIC_ADDRESS = { address: "93.184.216.34", family: 4 } as const;

/**
 * Answer lookups of these public hosts without asking a real DNS server. Code
 * that sends through the DNS-pinned transport resolves its destination before
 * it calls the test's own `fetch`, so without this a test with a fake provider
 * still fails whenever the machine can't resolve the provider's name. Every
 * other host is looked up as usual.
 */
export function answerPublicDns(...hosts: string[]): void {
  const answered = new Set(hosts);
  const realLookup = dnsPromises.lookup;
  const lookup = (async (host: string, options?: unknown) => {
    if (!answered.has(host)) return await realLookup(host, options as never);
    const all = typeof options === "object" && options !== null && "all" in options && options.all;
    return all ? [PUBLIC_ADDRESS] : PUBLIC_ADDRESS;
  }) as typeof realLookup;
  mock.module("node:dns/promises", () => ({
    ...dnsPromises,
    lookup,
    default: { ...dnsPromises, lookup },
  }));
}
