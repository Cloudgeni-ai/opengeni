import { CreditDebitAmountConflictError } from "@opengeni/db";

/**
 * Settle one model response's charge, keeping the charge already recorded
 * under its key. The key is the provider's response id within the turn, and a
 * provider can repeat an id for a different response; that must not fail the
 * turn. Resolves to null when an earlier, different charge stands.
 */
export async function keepingFirstCharge<T>(settle: () => Promise<T>): Promise<T | null> {
  try {
    return await settle();
  } catch (error) {
    if (!(error instanceof CreditDebitAmountConflictError)) throw error;
    console.warn("[billing] a repeated model response id kept its first charge", {
      type: error.debitType,
      sourceId: error.sourceId,
      chargedMicros: error.chargedMicros,
      requestedMicros: error.requestedMicros,
    });
    return null;
  }
}
