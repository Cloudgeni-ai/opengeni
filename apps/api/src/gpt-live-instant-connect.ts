import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import type { Observability } from "@opengeni/observability";
import { z } from "zod";
import { CodexRealtimeBrokerError } from "./codex-realtime";
import type { GptLiveEndpointProfile } from "./gpt-live";

/**
 * OpenAI Instant Connect for GPT-Live (guides/voice-webrtc#use-instant-connect).
 * When a caller is likely to start a call, the browser's offer is exchanged
 * for a provider answer in advance (`POST /v1/live/connections`, with the
 * session so it starts by itself). Nothing runs or bills until ICE checks
 * activate the connection, which happens only after the answer is applied.
 *
 * The answer is what activates the connection, so it never reaches the
 * browser before the call starts: the server seals it into an opaque ticket
 * bound to the caller, session and model, and returns it only from the
 * call's own negotiation, after the call was admitted and recorded like any
 * other. Starting then makes no provider request. A sealed ticket needs no
 * server-side store, so any API replica can redeem it.
 */

/** Refresh or replace a ticket this long before it expires. */
export const INSTANT_CONNECT_MIN_REMAINING_MS = 30_000;

/**
 * Preparations per caller: a burst for opening a few chats, then about one
 * every six seconds (refreshes as the conversation changes are debounced by
 * the client). Per API process; the provider charges nothing for them.
 */
export const INSTANT_CONNECT_RATE_LIMIT = { capacity: 20, refillPerSecond: 1 / 6 } as const;

/**
 * What happened to prepared connections. `prepared` and `refreshed` are the
 * preparation requests; at a call's start the ticket is `used` (no provider
 * request), `used_after_refresh` (the session had changed), or `not_used`
 * (expired, another offer or refused: the call negotiated as before). Unused
 * preparations are `prepared` minus both `used` outcomes. Not billing.
 */
export type InstantConnectEvent =
  | "prepared"
  | "refreshed"
  | "rate_limited"
  | "failed"
  | "used"
  | "used_after_refresh"
  | "not_used";

export function observeInstantConnect(
  observability: Pick<Observability, "incrementCounter"> | null | undefined,
  event: InstantConnectEvent,
): void {
  try {
    observability?.incrementCounter({
      name: "opengeni_realtime_connection_tickets_total",
      help: "GPT-Live connections prepared in advance (Instant Connect) by event: prepared, refreshed, rate_limited, failed, and at call start used, used_after_refresh or not_used.",
      labels: { event },
    });
  } catch {
    // Telemetry never changes a call.
  }
}

const Ticket = z
  .object({
    version: z.literal(1),
    /** The provider's connection id (needed to refresh). */
    id: z.string().min(1).max(512),
    /** Provider expiry, Unix milliseconds. */
    expiresAt: z.number().int().positive(),
    /** The provider's SDP answer. */
    answer: z
      .string()
      .min(1)
      .max(64 * 1024),
    /** SHA-256 of the browser offer the answer is for. */
    offer: z.string().length(64),
    /** SHA-256 of the session configuration the connection starts with. */
    session: z.string().length(64),
    dataChannelId: z.number().int().min(0).max(65_534).nullable(),
  })
  .strict();
export type InstantConnectTicket = z.infer<typeof Ticket>;

export type InstantConnectBinding = {
  accountId: string;
  workspaceId: string;
  sessionId: string;
  subjectId: string;
  model: string;
  /** The provider host the connection was prepared on. */
  url: string;
};

export function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

/**
 * A stable fingerprint of a session configuration: the same instructions,
 * conversation, voice and timing settings give the same value.
 */
export function gptLiveSessionFingerprint(session: Record<string, unknown>): string {
  return sha256Hex(stableJson(session));
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.entries(value as Record<string, unknown>)
      .filter(([, entry]) => entry !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, entry]) => `${JSON.stringify(key)}:${stableJson(entry)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

/**
 * Seals tickets under the first secret and opens them under any (the rest
 * are being retired). Encrypted, not only signed: the answer inside would
 * let its holder start the call without the server.
 */
export function instantConnectTicketCodec(
  secrets: readonly string[],
  binding: InstantConnectBinding,
) {
  const keys = secrets.map((secret) =>
    createHash("sha256").update("opengeni:gpt-live-instant-connect:v1\0").update(secret).digest(),
  );
  const key = keys[0];
  if (!key) throw new Error("instant connect ticket secret is missing");
  const aad = createHash("sha256")
    .update(
      JSON.stringify([
        binding.accountId,
        binding.workspaceId,
        binding.sessionId,
        binding.subjectId,
        binding.model,
        binding.url,
      ]),
    )
    .digest();
  return {
    seal(ticket: InstantConnectTicket): string {
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", key, iv);
      cipher.setAAD(aad);
      const bytes = Buffer.concat([
        cipher.update(JSON.stringify(Ticket.parse(ticket)), "utf8"),
        cipher.final(),
      ]);
      return Buffer.concat([iv, cipher.getAuthTag(), bytes]).toString("base64url");
    },
    /** The ticket, or null when it is not one this server sealed for this binding. */
    open(value: string): InstantConnectTicket | null {
      if (value.length > 16_384 || !/^[A-Za-z0-9_-]+$/.test(value)) return null;
      const bytes = Buffer.from(value, "base64url");
      if (bytes.length < 29) return null;
      for (const candidate of keys) {
        try {
          const decipher = createDecipheriv("aes-256-gcm", candidate, bytes.subarray(0, 12));
          decipher.setAAD(aad);
          decipher.setAuthTag(bytes.subarray(12, 28));
          const json = Buffer.concat([
            decipher.update(bytes.subarray(28)),
            decipher.final(),
          ]).toString("utf8");
          const parsed = Ticket.safeParse(JSON.parse(json));
          return parsed.success ? parsed.data : null;
        } catch {
          // Not under this key; try the next.
        }
      }
      return null;
    },
  };
}

/** The provider's Instant Connect URL for a `/live/sessions` endpoint, or null when it has none. */
export function gptLiveConnectionsUrl(profile: GptLiveEndpointProfile): string | null {
  if (!profile.capabilities.instantConnect) return null;
  return profile.url.replace(/\/live\/sessions$/, "/live/connections");
}

/**
 * Create a connection ticket for `sdp`, or refresh `ticketId`. A refresh
 * that keeps the connection returns the same answer; one that replaces it
 * returns the new connection, whose answer is for the same offer.
 * Errors never carry the request, its headers or the provider body.
 */
export async function prepareGptLiveConnection(input: {
  profile: GptLiveEndpointProfile;
  session: Record<string, unknown>;
  sdp: string;
  dataChannelId?: number | undefined;
  /** The connection to refresh. */
  ticketId?: string | undefined;
  signal?: AbortSignal | undefined;
  fetch?: typeof fetch;
}): Promise<{ id: string; expiresAt: number; sdp: string }> {
  const base = gptLiveConnectionsUrl(input.profile);
  if (!base) {
    throw new CodexRealtimeBrokerError(
      "invalid_request",
      "This voice model cannot prepare a connection in advance",
    );
  }
  if (input.dataChannelId !== undefined && !input.profile.capabilities.preNegotiatedDataChannel) {
    throw new CodexRealtimeBrokerError(
      "invalid_request",
      "This voice model does not take a pre-negotiated data channel",
    );
  }
  const signal = AbortSignal.any([
    AbortSignal.timeout(20_000),
    ...(input.signal ? [input.signal] : []),
  ]);
  let response: Response;
  try {
    response = await (input.fetch ?? fetch)(
      input.ticketId ? `${base}/${encodeURIComponent(input.ticketId)}` : base,
      {
        method: "POST",
        signal,
        headers: { ...input.profile.headers, "content-type": "application/json" },
        body: JSON.stringify({
          // Included so the connection starts by itself once activated: no
          // webhook or server-side start is needed.
          session: input.session,
          transport: {
            type: "webrtc",
            sdp: input.sdp,
            ...(input.dataChannelId === undefined ? {} : { dcid: input.dataChannelId }),
          },
        }),
      },
    );
  } catch {
    throw new CodexRealtimeBrokerError(
      signal.aborted ? "timeout" : "network_error",
      "Hosted voice connection could not be prepared",
    );
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new CodexRealtimeBrokerError(
      response.status === 429 ? "rate_limited" : "provider_error",
      "Hosted voice connection could not be prepared",
      response.status,
    );
  }
  const body = (await response.json().catch(() => null)) as {
    id?: unknown;
    expires_at?: unknown;
    transport?: { sdp?: unknown };
  } | null;
  const sdp = body?.transport?.sdp;
  const id = body?.id;
  const expiresAt = body?.expires_at;
  if (
    typeof sdp !== "string" ||
    !sdp ||
    sdp.length > 64 * 1024 ||
    typeof id !== "string" ||
    !id ||
    id.length > 512 ||
    typeof expiresAt !== "number" ||
    !Number.isFinite(expiresAt)
  ) {
    throw new CodexRealtimeBrokerError(
      "invalid_provider_response",
      "Hosted voice returned an invalid prepared connection",
    );
  }
  return { id, expiresAt: Math.floor(expiresAt * 1000), sdp };
}

type TicketCodec = ReturnType<typeof instantConnectTicketCodec>;

/**
 * Prepare a connection for `sdp` (or refresh the one in `ticket`, which must
 * be for the same offer) and seal it into a ticket for the codec's binding.
 */
export async function prepareInstantConnectTicket(input: {
  codec: TicketCodec;
  profile: GptLiveEndpointProfile;
  session: Record<string, unknown>;
  sdp: string;
  dataChannelId?: number | undefined;
  ticket?: string | undefined;
  signal?: AbortSignal | undefined;
  fetch?: typeof fetch;
}): Promise<{ ticket: string; expiresAt: Date }> {
  const offer = sha256Hex(input.sdp);
  const previous = input.ticket ? input.codec.open(input.ticket) : null;
  if (input.ticket && (!previous || previous.offer !== offer)) {
    throw new CodexRealtimeBrokerError(
      "invalid_request",
      "The prepared connection is not for this offer",
    );
  }
  const prepared = await prepareGptLiveConnection({
    profile: input.profile,
    session: input.session,
    sdp: input.sdp,
    dataChannelId: input.dataChannelId,
    ticketId: previous?.id,
    signal: input.signal,
    ...(input.fetch ? { fetch: input.fetch } : {}),
  });
  return {
    ticket: input.codec.seal({
      version: 1,
      id: prepared.id,
      expiresAt: prepared.expiresAt,
      answer: prepared.sdp,
      offer,
      session: gptLiveSessionFingerprint(input.session),
      dataChannelId: input.dataChannelId ?? null,
    }),
    expiresAt: new Date(prepared.expiresAt),
  };
}

/**
 * The prepared answer for a call starting with `ticket`, or null when the
 * call must negotiate as usual (no such ticket for this caller, expiring,
 * for another offer or channel, or not refreshable). A session that changed
 * since it was prepared (new conversation or voice settings) refreshes the
 * connection with the current session first: one short request that keeps
 * or replaces the answer for this same offer.
 */
export async function redeemInstantConnectTicket(input: {
  codec: TicketCodec | null;
  ticket: string;
  profile: GptLiveEndpointProfile;
  session: Record<string, unknown>;
  sdp: string;
  dataChannelId?: number | undefined;
  now: number;
  signal?: AbortSignal | undefined;
  fetch?: typeof fetch;
}): Promise<{ answer: string; refreshed: boolean } | null> {
  const ticket = input.codec?.open(input.ticket) ?? null;
  if (
    !ticket ||
    ticket.expiresAt - input.now <= INSTANT_CONNECT_MIN_REMAINING_MS ||
    ticket.offer !== sha256Hex(input.sdp) ||
    ticket.dataChannelId !== (input.dataChannelId ?? null)
  ) {
    return null;
  }
  if (ticket.session === gptLiveSessionFingerprint(input.session)) {
    return { answer: ticket.answer, refreshed: false };
  }
  const refreshed = await prepareGptLiveConnection({
    profile: input.profile,
    session: input.session,
    sdp: input.sdp,
    dataChannelId: input.dataChannelId,
    ticketId: ticket.id,
    signal: input.signal,
    ...(input.fetch ? { fetch: input.fetch } : {}),
  }).catch((error: unknown) => {
    if (input.signal?.aborted) throw error;
    return null;
  });
  return refreshed ? { answer: refreshed.sdp, refreshed: true } : null;
}
