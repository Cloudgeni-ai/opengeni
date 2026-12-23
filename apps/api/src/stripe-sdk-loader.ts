/** The Stripe SDK, evaluated on first use. The literal synchronous require stays
 * visible to the release bundler, and names the ESM wrapper so every caller
 * shares one copy and its error classes match. */
export function stripeSdk(): typeof import("stripe").default {
  return (require("./stripe-sdk.js") as typeof import("./stripe-sdk")).default;
}
