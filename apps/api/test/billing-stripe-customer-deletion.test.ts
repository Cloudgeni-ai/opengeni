import { afterEach, describe, expect, test } from "bun:test";
import {
  deleteClosedOrganizationStripeCustomers,
  StripeCustomerDeletionBlocked,
} from "../src/billing-stripe-customer";

const ORGANIZATION = "7f0f5a4e-0c55-4c0e-9d7f-6a1f0c1b2d3e";
const LIVE = "sk_live_fixture";
const TEST = "sk_test_fixture";

type Customer = { id: string; organizationId?: string; deleted?: true };
type Failure = { status: number; type: string };

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

/** Stripe as two separate accounts, one per secret key. */
function fakeStripe(
  customers: Record<string, Customer[]>,
  options: { failure?: Failure; searchHasMore?: boolean } = {},
) {
  const calls: string[] = [];
  const respond = (status: number, body: unknown) => Response.json(body, { status });
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input as string, init);
    const url = new URL(request.url);
    if (url.hostname !== "api.stripe.com") throw new Error(`unexpected request to ${url.hostname}`);
    const key = request.headers.get("authorization")!.replace("Bearer ", "");
    const mode = key === LIVE ? "live" : "test";
    if (options.failure) {
      const { status, type } = options.failure;
      return respond(status, { error: { type, message: "refused" } });
    }
    const own = customers[key] ?? [];
    if (url.pathname === "/v1/customers/search") {
      const query = url.searchParams.get("query")!;
      calls.push(`${mode} search ${query}`);
      const data = own.filter(
        (customer) =>
          !customer.deleted &&
          query === `metadata['opengeni_account_id']:'${customer.organizationId}'`,
      );
      return respond(200, {
        object: "search_result",
        data: data.map(({ id }) => ({ id, object: "customer" })),
        has_more: options.searchHasMore ?? false,
      });
    }
    const id = url.pathname.replace("/v1/customers/", "");
    calls.push(`${mode} ${request.method} ${id}`);
    const customer = own.find((candidate) => candidate.id === id);
    if (!customer || (request.method === "DELETE" && customer.deleted)) {
      return respond(404, {
        error: { type: "invalid_request_error", code: "resource_missing", message: "No such one" },
      });
    }
    if (request.method === "DELETE") customer.deleted = true;
    return respond(200, { id, object: "customer", ...(customer.deleted ? { deleted: true } : {}) });
  }) as typeof fetch;
  return {
    calls,
    remaining: (key: string) =>
      (customers[key] ?? []).filter((customer) => !customer.deleted).map(({ id }) => id),
  };
}

async function run(
  keys: { primary?: string; other?: string },
  mappings: Parameters<typeof deleteClosedOrganizationStripeCustomers>[2],
  prior: Record<string, true> = {},
) {
  const recorded: string[] = [];
  let blocked: { reason: string; terminal: boolean } | null = null;
  try {
    await deleteClosedOrganizationStripeCustomers(
      { stripeSecretKey: keys.primary, stripeAccountDeletionOtherModeSecretKey: keys.other },
      ORGANIZATION,
      mappings,
      prior,
      async (key) => {
        recorded.push(key);
        return null;
      },
    );
  } catch (error) {
    if (!(error instanceof StripeCustomerDeletionBlocked)) throw error;
    blocked = { reason: error.reason, terminal: error.terminal };
  }
  return { recorded, blocked };
}

describe("deleting a closed organization's Stripe customers", () => {
  test("each customer goes in its own mode, and nobody else's customer is touched", async () => {
    const stripe = fakeStripe({
      [LIVE]: [{ id: "cus_live" }, { id: "cus_other", organizationId: "another-organization" }],
      [TEST]: [{ id: "cus_test" }, { id: "cus_live" }],
    });
    const result = await run({ primary: LIVE, other: TEST }, [
      { provider: "stripe:live", id: "cus_live" },
      { provider: "stripe:test", id: "cus_test" },
    ]);
    expect(result).toEqual({ recorded: [], blocked: null });
    expect(stripe.remaining(LIVE)).toEqual(["cus_other"]);
    // The same id in the other mode is a different customer.
    expect(stripe.remaining(TEST)).toEqual(["cus_live"]);
  });

  test("a customer Stripe created but we never saved is found and deleted", async () => {
    const stripe = fakeStripe({
      [LIVE]: [
        { id: "cus_unsaved", organizationId: ORGANIZATION },
        { id: "cus_other", organizationId: "another-organization" },
      ],
    });
    expect((await run({ primary: LIVE }, [])).blocked).toBeNull();
    expect(stripe.remaining(LIVE)).toEqual(["cus_other"]);
  });

  test("nothing is deleted when a customer's mode has no key", async () => {
    const stripe = fakeStripe({ [LIVE]: [{ id: "cus_live" }], [TEST]: [{ id: "cus_test" }] });
    const mappings = [
      { provider: "stripe:live", id: "cus_live" },
      { provider: "stripe:test", id: "cus_test" },
    ] as const;
    expect((await run({ primary: LIVE }, mappings)).blocked).toEqual({
      reason: "stripe_mode_credentials_missing",
      terminal: true,
    });
    expect((await run({ primary: LIVE, other: LIVE }, mappings)).blocked).toEqual({
      reason: "stripe_keys_do_not_cover_both_modes",
      terminal: true,
    });
    expect((await run({}, [{ provider: "stripe", id: "cus_live" }])).blocked).toEqual({
      reason: "stripe_credentials_missing",
      terminal: true,
    });
    expect(stripe.calls).toEqual([]);
  });

  test("a customer saved without its mode is looked for in both, once", async () => {
    const stripe = fakeStripe({ [LIVE]: [], [TEST]: [{ id: "cus_old" }] });
    const mappings = [{ provider: "stripe", id: "cus_old" }] as const;
    const first = await run({ primary: LIVE, other: TEST }, mappings);
    expect(first.blocked).toBeNull();
    expect(first.recorded).toHaveLength(1);
    expect(first.recorded[0]).toStartWith(`stripe_legacy:${ORGANIZATION}:`);
    // The customer id itself is not kept.
    expect(first.recorded[0]).not.toContain("cus_old");
    expect(stripe.remaining(TEST)).toEqual([]);

    stripe.calls.length = 0;
    const again = await run({ primary: LIVE, other: TEST }, mappings, {
      [first.recorded[0]!]: true,
    });
    expect(again).toEqual({ recorded: [], blocked: null });
    expect(stripe.calls.filter((call) => call.includes("cus_old"))).toEqual([]);
  });

  test("with one key, a customer of unknown mode only counts as gone when Stripe knew it", async () => {
    const mappings = [{ provider: "stripe", id: "cus_old" }] as const;
    fakeStripe({ [LIVE]: [] });
    // It may still exist in the mode we can't see.
    expect(await run({ primary: LIVE }, mappings)).toEqual({
      recorded: [],
      blocked: { reason: "stripe_legacy_customer_mode_unverified", terminal: true },
    });
    // Deleted by an earlier try that stopped before it was recorded.
    fakeStripe({ [LIVE]: [{ id: "cus_old", deleted: true }] });
    const retried = await run({ primary: LIVE }, mappings);
    expect(retried.blocked).toBeNull();
    expect(retried.recorded).toHaveLength(1);
  });

  test("a refused key needs an operator, and an unfinished search is tried again", async () => {
    const mappings = [{ provider: "stripe:live", id: "cus_live" }] as const;
    for (const [status, type] of [
      [401, "authentication_error"],
      [403, "permission_error"],
    ] as const) {
      fakeStripe({}, { failure: { status, type } });
      for (const saved of [mappings, []]) {
        expect((await run({ primary: LIVE }, saved)).blocked).toEqual({
          reason: "stripe_credentials_rejected",
          terminal: true,
        });
      }
    }
    fakeStripe({ [LIVE]: [] }, { searchHasMore: true });
    expect((await run({ primary: LIVE }, [])).blocked).toEqual({
      reason: "stripe_search_index_pending",
      terminal: false,
    });
  });
});
