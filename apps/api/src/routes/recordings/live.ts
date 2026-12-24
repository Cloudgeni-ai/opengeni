import type { VoiceInputPricing } from "@opengeni/config";
import {
  AppendRecordingLiveSegmentsRequest,
  CreateRecordingLiveSessionRequest,
  type RecordingLiveSession,
} from "@opengeni/contracts";
import {
  type ApiRouteDeps,
  RecordingTranscriptionError,
  type TranscriptionBilling,
  type TranscriptionSettlement,
  estimateRecordingTranscriptionCostMicros,
  findRecordingTranscriptionModel,
} from "@opengeni/core";
import {
  type CreditDebitAttribution,
  type RecordingLiveModel,
  type RecordingLiveRange,
  appendRecordingLiveSegments,
  listRecordingLiveSegments,
  releaseRecordingLiveGrant,
  startRecordingLiveTrack,
} from "@opengeni/db";
import type { Hono } from "hono";
import { ApiHttpError } from "../../http/api-error";
import { parseRequestJson } from "../../http/request-body";
import { requireAiProcessingConsent } from "../ai-processing-consent";
import type { RecordingChoices } from "./model-choices";
import { base, creditRefusal, guard, invalid, recordingIdParam } from "./requests";
import type { RecordingRouteContext } from "./route-context";

/**
 * The charge for one range of a track's live audio. The audio goes from the
 * recorder straight to the provider, so the total the recorder reports (it
 * never shrinks) is the measure, labelled `client_reported_duration` on the
 * ledger. Each range is its own unit, named by both ends.
 */
function liveSettlement(
  actor: { accountId: string; workspaceId: string; creditAttribution: CreditDebitAttribution },
  input: {
    recordingId: string;
    trackNumber: number;
    live: RecordingLiveModel;
    pricing: VoiceInputPricing;
    range: RecordingLiveRange;
  },
): TranscriptionSettlement {
  const { fromMilliseconds, toMilliseconds } = input.range;
  return {
    accountId: actor.accountId,
    workspaceId: actor.workspaceId,
    providerId: input.live.providerId,
    model: input.live.model,
    pricing: input.pricing,
    usage: null,
    billing: {
      sourceId: `${input.recordingId}:live:${input.trackNumber}:${fromMilliseconds}-${toMilliseconds}`,
      attribution: actor.creditAttribution,
      clientReportedDurationSeconds: (toMilliseconds - fromMilliseconds) / 1_000,
    },
  };
}

export function registerLiveRecordingRoutes(
  app: Hono,
  deps: ApiRouteDeps,
  helpers: RecordingRouteContext,
  choices: RecordingChoices,
): void {
  const { db, observability } = deps;
  const { count, deployment, registry, actorFor, liveChargedInCredits } = helpers;
  const { admitRecordingUsage, liveModelChoice } = choices;
  /**
   * Whether a live model's audio is charged in credits for this account, and
   * the billing that can charge it: a receipt inside the save of live text,
   * then the debit.
   */
  function liveCharging(
    live: RecordingLiveModel,
    accountId: string,
  ): {
    billing: TranscriptionBilling;
    recordReceipt: NonNullable<TranscriptionBilling["recordReceipt"]>;
    pricing: VoiceInputPricing;
  } | null {
    const provider = registry.get(live.providerId);
    const pricing = findRecordingTranscriptionModel(registry, live.providerId, live.model, "live")
      ?.spec.creditPricing;
    const billing = deps.transcription?.billing;
    const recordReceipt = billing?.recordReceipt?.bind(billing);
    if (!pricing || !billing || !recordReceipt || !liveChargedInCredits(provider, accountId)) {
      return null;
    }
    return { billing, recordReceipt, pricing };
  }

  /**
   * Apply the debit for a live range whose receipt committed with its save.
   * The text is saved, so a failure is logged, never an error response: the
   * workspace's next voice admission applies the debit from the receipt.
   */
  async function debitLiveAudio(
    billing: TranscriptionBilling,
    settlement: TranscriptionSettlement,
    input: { recordingId: string; trackNumber: number },
  ): Promise<void> {
    try {
      await billing.settle(settlement);
    } catch (error) {
      observability?.error("live transcript debit is unsettled; its receipt is reconciled later", {
        workspaceId: settlement.workspaceId,
        recordingId: input.recordingId,
        trackNumber: input.trackNumber,
        providerId: settlement.providerId,
        sourceId: settlement.billing.sourceId,
        error: error instanceof Error ? error.message.slice(0, 500) : String(error),
      });
    }
  }

  /**
   * A grant to stream one track of a recording being captured to a live
   * model. The client connects to the provider itself; the grant carries a
   * short-lived credential (single-use for ElevenLabs, a URL presigned for
   * a minute for Amazon Transcribe), never the workspace's key.
   */
  app.post(`${base}/:recordingId/live-session`, async (c) => {
    await requireAiProcessingConsent(c, deps);
    const actor = await actorFor(c, "sessions:create");
    const recordingId = recordingIdParam(c);
    const body = await parseRequestJson(c, CreateRecordingLiveSessionRequest);
    const { provider, spec } = liveModelChoice(body);
    // A client says which live protocols it speaks; one that says nothing
    // predates the choice and speaks only the first two.
    const spoken = c.req.query("protocols")?.split(",") ?? [
      "elevenlabs.scribe_realtime",
      "openai.realtime",
    ];
    if (provider.liveProtocol && !spoken.includes(provider.liveProtocol)) {
      throw new ApiHttpError(409, {
        code: "conflict",
        message: `Update the app to see a live transcript from ${provider.name}.`,
        retryable: false,
        details: { code: "not_supported", providerId: provider.id },
      });
    }
    // EU-only: the client takes the minted secret straight to the provider,
    // past the server's transport guard, so the secret itself is refused.
    await deployment.assertRegion(provider.id, actor, "live_transcription");
    await admitRecordingUsage(actor);
    // A live model the deployment pays for spends credits, so the payer is
    // admitted before any audio can reach it; one with no credit price isn't
    // served while credits are billed.
    const bounded = liveChargedInCredits(provider, actor.accountId);
    if (bounded) {
      const charging = liveCharging(
        { providerId: provider.id, model: spec.model },
        actor.accountId,
      );
      if (!charging) {
        throw new ApiHttpError(503, {
          code: "upstream_unavailable",
          message: "This live transcription model isn't available on this deployment.",
          retryable: false,
          details: { code: "model_unavailable", providerId: provider.id },
        });
      }
      const refused = await creditRefusal(() =>
        charging.billing.admit({
          accountId: actor.accountId,
          workspaceId: actor.workspaceId,
          attribution: actor.creditAttribution,
          feature: "live_transcript",
        }),
      );
      if (refused) throw refused;
    }
    const resolved = await deployment.credentials(provider.id, actor);
    const liveLabels = { provider: provider.id, model: spec.model, funding: provider.funding };
    const liveHelp = "Live transcript sessions asked for, by outcome.";
    // Deployment accounts hold their own credential; only a key provider needs the workspace's.
    if (resolved === "missing") {
      count("opengeni_recording_live_sessions_total", liveHelp, {
        ...liveLabels,
        outcome: "no_credentials",
      });
      throw new ApiHttpError(409, {
        code: "conflict",
        message: `Add an ${provider.name} API key to this workspace's models to see a live transcript.`,
        retryable: false,
        details: { code: "credential_unavailable", providerId: provider.id },
      });
    }
    const { language } = await guard(() =>
      startRecordingLiveTrack(db, {
        ...actor,
        recordingId,
        trackNumber: body.trackNumber,
        providerId: provider.id,
        model: spec.model,
        bounded,
      }),
    );
    let grant;
    try {
      grant = await provider.createLiveSession!(
        { model: spec.model, language: language ?? undefined },
        resolved.credentials,
      );
    } catch (error) {
      // No session started, so it doesn't count toward the track's sessions.
      await releaseRecordingLiveGrant(db, {
        ...actor,
        recordingId,
        trackNumber: body.trackNumber,
      }).catch(() => undefined);
      count("opengeni_recording_live_sessions_total", liveHelp, {
        ...liveLabels,
        outcome: error instanceof RecordingTranscriptionError ? `provider_${error.code}` : "error",
      });
      if (!(error instanceof RecordingTranscriptionError)) throw error;
      const rejected = error.code === "unauthorized";
      throw new ApiHttpError(rejected ? 409 : 502, {
        code: rejected ? "conflict" : "upstream_unavailable",
        message: rejected
          ? provider.funding === "deployment"
            ? `${provider.name} rejected this deployment's credentials.`
            : `${provider.name} rejected this workspace's API key.`
          : error.code === "quota_exceeded"
            ? `${provider.name} has no credit left for a live transcript.`
            : error.code === "not_supported"
              ? `${provider.name} can't start a live transcript for this recording.`
              : `${provider.name} could not start a live transcript. Try again.`,
        retryable: error.retryable,
        details: { code: error.code, providerId: provider.id },
      });
    }
    count("opengeni_recording_live_sessions_total", liveHelp, {
      ...liveLabels,
      outcome: "started",
    });
    const session: RecordingLiveSession = {
      providerId: provider.id,
      model: spec.model,
      protocol: grant.protocol,
      url: grant.url,
      ...(grant.token ? { token: grant.token } : {}),
      ...(grant.webrtcUrl ? { webrtcUrl: grant.webrtcUrl } : {}),
      audio: grant.audio,
      expiresAt: grant.expiresAt.toISOString(),
    };
    c.header("cache-control", "no-store");
    return c.json(session, 201);
  });

  /** Save finished live text for one track; only the person recording may. */
  app.post(`${base}/:recordingId/live-segments`, async (c) => {
    const actor = await actorFor(c, "sessions:create");
    const recordingId = recordingIdParam(c);
    const body = await parseRequestJson(c, AppendRecordingLiveSegmentsRequest);
    const liveSpec = (live: RecordingLiveModel) =>
      findRecordingTranscriptionModel(registry, live.providerId, live.model, "live")?.spec;
    // Charged in this save's transaction: the receipt and the charged mark
    // commit with the text, so overlapping saves or retries charge a range
    // once; the debit follows the commit.
    const debit: { settlement?: TranscriptionSettlement; billing?: TranscriptionBilling } = {};
    const { live, addedMilliseconds, charged, ...result } = await guard(() =>
      appendRecordingLiveSegments(db, {
        ...actor,
        recordingId,
        trackNumber: body.trackNumber,
        streamedMilliseconds: body.streamedMilliseconds,
        pricing: (current) => {
          const spec = liveSpec(current);
          const charging = liveCharging(current, actor.accountId);
          return {
            listPriceMicros:
              spec && spec.usdPerHour !== null
                ? (milliseconds) =>
                    estimateRecordingTranscriptionCostMicros(spec, milliseconds) ?? 0
                : null,
            charge: charging
              ? async (tx, range) => {
                  debit.settlement = liveSettlement(actor, {
                    recordingId,
                    trackNumber: body.trackNumber,
                    live: current,
                    pricing: charging.pricing,
                    range,
                  });
                  debit.billing = charging.billing;
                  await charging.recordReceipt(tx, debit.settlement);
                }
              : null,
          };
        },
        segments: body.segments,
      }),
    );
    if (charged && debit.settlement && debit.billing) {
      await debitLiveAudio(debit.billing, debit.settlement, {
        recordingId,
        trackNumber: body.trackNumber,
      });
    }
    const spec = live ? liveSpec(live) : undefined;
    const streamedSeconds = addedMilliseconds / 1_000;
    if (live && streamedSeconds > 0) {
      const provider = registry.get(live.providerId);
      const labels = {
        provider: live.providerId,
        model: live.model,
        funding: provider?.funding ?? "none",
      };
      count(
        "opengeni_recording_live_audio_seconds_total",
        "Seconds of audio streamed to live transcript models.",
        labels,
        streamedSeconds,
      );
      const costMicros = spec
        ? estimateRecordingTranscriptionCostMicros(spec, streamedSeconds * 1_000)
        : null;
      if (costMicros !== null) {
        count(
          "opengeni_recording_live_cost_usd_total",
          "Live transcript provider spend at list price, in US dollars.",
          labels,
          costMicros / 1_000_000,
        );
      }
    }
    return c.json(result);
  });

  /** Live text saved after `after`, for anyone who can see the recording. */
  app.get(`${base}/:recordingId/live-segments`, async (c) => {
    const actor = await actorFor(c, "sessions:read");
    const recordingId = recordingIdParam(c);
    const after = Number(c.req.query("after") ?? 0);
    if (!Number.isSafeInteger(after) || after < 0) throw invalid("after must be a sequence number");
    return c.json(
      await guard(() => listRecordingLiveSegments(db, { ...actor, recordingId, after })),
    );
  });
}
