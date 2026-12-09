import { boundSessionEventPayloadForWrite } from "@opengeni/contracts";
import { withoutProviderCitationHandlesInEventPayload } from "@opengeni/contracts/provider-citation-handles";

/**
 * The durable form of session-event rows, applied just before INSERT: the
 * per-type payload bound, and model-written answer text without the provider's
 * web-search citation handles (`withoutProviderCitationHandlesInEventPayload`;
 * model history keeps them). The inserted rows are what live subscribers
 * receive too. Rows with nothing to change keep their exact object identity.
 */
export function withBoundSessionEventPayloads<Row extends { type: string; payload?: unknown }>(
  rows: readonly Row[],
): Row[] {
  return rows.map((row) => {
    if (!Object.hasOwn(row, "payload")) return row;
    const payload = boundSessionEventPayloadForWrite(
      row.type,
      withoutProviderCitationHandlesInEventPayload(row.type, row.payload),
    );
    return payload === row.payload ? row : { ...row, payload };
  });
}
