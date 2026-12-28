import {
  assertNatsUrl,
  INVALID_NATS_URL_EXPECTATION,
  invalidConnectionSetting,
} from "@opengeni/config";
import { connect, type ConnectionOptions, type NatsConnection } from "nats";

/** Connect without letting a malformed URL, which can hold a password, into an error. */
export async function connectNats(
  options: ConnectionOptions,
  open: typeof connect = connect,
): Promise<NatsConnection> {
  for (const server of [options.servers ?? []].flat()) assertNatsUrl(server);
  try {
    return await open(options);
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code !== "ERR_INVALID_URL") throw error;
    throw invalidConnectionSetting("OPENGENI_NATS_URL", INVALID_NATS_URL_EXPECTATION);
  }
}
