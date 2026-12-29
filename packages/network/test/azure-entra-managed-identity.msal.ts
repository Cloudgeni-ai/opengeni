// Microsoft's managed identity client (MSAL) against a stand-in identity
// endpoint, reached only through the token source's fetch. MSAL keeps the
// identity source, endpoint and network client of the first managed identity
// client it creates for the whole process, so azure-entra.test.ts runs this
// file in a fresh process for each identity source: App Service
// (IDENTITY_ENDPOINT set) or an Azure VM's instance metadata service (no
// identity variables at all). Nothing here reaches a real endpoint.
import { expect, test } from "bun:test";

import { AzureEntraTokenError, createAzureEntraAccessTokenSource } from "../src/azure-entra";

const CLIENT = "00000000-0000-4000-8000-000000000002";
const SOURCE = process.env.OPENGENI_TEST_MANAGED_IDENTITY_SOURCE;
const ENDPOINT_ORIGIN =
  SOURCE === "app_service"
    ? new URL(process.env.IDENTITY_ENDPOINT ?? "").origin
    : "http://169.254.169.254";

test(`a managed identity the ${SOURCE} endpoint refuses is a rejection; an outage stays temporary`, async () => {
  expect(["app_service", "imds"]).toContain(SOURCE);
  // Every source answers through one fetch that delegates to the current
  // stand-in, because MSAL keeps the first source's network client.
  let current: () => Promise<Response> = async () => Response.json({}, { status: 500 });
  const requested: string[] = [];
  const outcome = async (respond: () => Promise<Response>) => {
    current = respond;
    requested.length = 0;
    const source = createAzureEntraAccessTokenSource(
      { source: "managed_identity", clientId: CLIENT },
      {
        fetch: async (url) => {
          requested.push(url);
          return await current();
        },
      },
    );
    const error = await source().then(
      () => null,
      (failure: unknown) => failure,
    );
    expect(error).toBeInstanceOf(AzureEntraTokenError);
    // The request went to this source's endpoint, so MSAL detected it.
    expect(requested.length).toBeGreaterThan(0);
    for (const url of requested) expect(new URL(url).origin).toBe(ENDPOINT_ORIGIN);
    const { reason, retryable } = error as AzureEntraTokenError;
    return { reason, retryable };
  };
  const answer = (status: number, description: string) => async () =>
    Response.json({ error: "invalid_request", error_description: description }, { status });
  // A wrong AZURE_CLIENT_ID or a host without that identity: the instance
  // metadata service and App Service answer 400 "Identity not found".
  for (const status of [400, 401, 403]) {
    expect(await outcome(answer(status, "Identity not found"))).toEqual({
      reason: "rejected",
      retryable: false,
    });
  }
  // The instance metadata service answers 404 while it is updating and 410
  // while it starts; Microsoft lists both as retryable.
  for (const status of [404, 410, 429, 500, 503]) {
    expect(await outcome(answer(status, "Try again later"))).toEqual({
      reason: "unavailable",
      retryable: true,
    });
  }
  expect(
    await outcome(async () => {
      throw new TypeError("fetch failed");
    }),
  ).toEqual({ reason: "unavailable", retryable: true });
});
