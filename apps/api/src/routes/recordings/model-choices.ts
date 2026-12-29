import { voiceInputCreditBillingActive } from "@opengeni/config";
import {
  REGION_RESTRICTED,
  type Recording,
  type RecordingTranscriptionModel,
  type RecordingTranscriptionOptions,
  type RecordingTranscriptionRequest,
  type WorkspaceRecordingSettings,
  WorkspaceVoiceInputSettings,
  resolveWorkspaceRecordingSettings,
  resolveWorkspaceVoiceInputEnabled,
} from "@opengeni/contracts";
import { type ApiRouteDeps, findRecordingTranscriptionModel } from "@opengeni/core";
import {
  dictationChoiceOf,
  dictationProviders,
  meetingModelFor,
  meetingModelWithoutCreditsFor,
  speechToTextServesMeetings,
} from "@opengeni/core/transcription-service";
import {
  type CreditDebitAttribution,
  checkWorkspaceAllowance,
  getRecording,
  getWorkspace,
} from "@opengeni/db";
import type { Hono } from "hono";
import { ApiHttpError } from "../../http/api-error";
import { creditRefusal, storedTranscription } from "./requests";
import type { RecordingRouteContext } from "./route-context";

/**
 * A new recording's language: the request's, else the workspace's meeting
 * language. Null asks to detect it even when the workspace names one. It is
 * settled when recording starts, because the live transcript streams from
 * the first second, and kept with the recording.
 */
export function meetingLanguage(
  requested: string | null | undefined,
  settings: WorkspaceRecordingSettings,
): string | undefined {
  if (requested === null) return undefined;
  return requested ?? settings.language;
}

/** A request takes at most this many keyterms, as the contract allows. */
const MAX_KEYTERMS = 100;

/**
 * The words a meeting transcript listens for: the recording's own first,
 * then the workspace's, each once whatever its case, cut at what one
 * request takes.
 */
export function meetingKeyterms(
  own: readonly string[] | undefined,
  workspace: readonly string[] | undefined,
): string[] {
  const seen = new Set<string>();
  const terms: string[] = [];
  for (const term of [...(own ?? []), ...(workspace ?? [])]) {
    const key = term.toLocaleLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    terms.push(term);
    if (terms.length === MAX_KEYTERMS) break;
  }
  return terms;
}

function dictationUnavailable(): ApiHttpError {
  return new ApiHttpError(503, {
    code: "upstream_unavailable",
    message: "Voice input isn't available on this deployment right now.",
    retryable: true,
    details: { code: "unavailable" },
  });
}

/** State and helpers that several of the route groups below share. */
export function createRecordingChoices(deps: ApiRouteDeps, helpers: RecordingRouteContext) {
  const { db, observability } = deps;
  const { deployment, registry } = helpers;
  /**
   * Transcripts and live previews count toward the workspace's usage
   * allowance at the provider's list price (0976), so new transcription work
   * is refused once the workspace's or the person's allowance is used up.
   * Work already started finishes.
   */
  async function admitRecordingUsage(actor: {
    accountId: string;
    workspaceId: string;
    subjectId: string;
  }): Promise<void> {
    const exhausted = await checkWorkspaceAllowance(db, {
      accountId: actor.accountId,
      workspaceId: actor.workspaceId,
      subjectId: actor.subjectId,
      fundedWithoutCredits: true,
    });
    if (!exhausted) return;
    throw new ApiHttpError(402, {
      code: exhausted.code,
      message: exhausted.message,
      retryable: false,
      outcomeUnknown: false,
      details: {
        scope: exhausted.scope,
        resetsAt: exhausted.resetsAt,
        ...(exhausted.subjectId ? { subjectId: exhausted.subjectId } : {}),
      },
    });
  }

  /**
   * The deployment's pinned model, else the request's, else the workspace's
   * default, else the first model this workspace can use (meetingModelFor).
   * A pinned deployment refuses any other model a request names.
   */
  async function transcriptionChoice(
    actor: { workspaceId: string; accountId: string; subjectId: string },
    requested: RecordingTranscriptionRequest,
  ): Promise<{
    providerId: string;
    model: string;
    options: RecordingTranscriptionOptions;
    /** Nobody chose the model: not the request, the workspace or a pinned deployment. */
    automatic: boolean;
  }> {
    const workspace = await getWorkspace(db, actor.workspaceId);
    const settings = resolveWorkspaceRecordingSettings(workspace?.settings);
    // A request that names its provider takes no default, not even its model.
    const defaults = requested.providerId
      ? null
      : await meetingModelFor(
          deployment,
          settings.transcription,
          {
            accountId: actor.accountId,
            workspaceId: actor.workspaceId,
            subjectId: actor.subjectId,
          },
          true,
        );
    const providerId = requested.providerId ?? defaults!.providerId;
    await deployment.assertEligible?.(providerId, actor);
    const model = requested.model ?? defaults?.model;
    const pinnedAway =
      deployment.pinned !== null &&
      (providerId !== deployment.pinned.providerId ||
        (model !== undefined && model !== deployment.pinned.model));
    const found =
      model && !pinnedAway ? findRecordingTranscriptionModel(registry, providerId, model) : null;
    // A meeting transcript places every word in time; a model that returns
    // only text serves meetings only where the deployment aligns its words.
    if (!found || !speechToTextServesMeetings(deployment, found.spec)) {
      throw new ApiHttpError(400, {
        code: "validation_failed",
        message: "This transcription model is not offered here.",
        retryable: false,
        details: { code: "unknown_model", providerId, model: model ?? null },
      });
    }
    const {
      providerId: _provider,
      model: _model,
      keyterms: ownKeyterms,
      ...rest
    } = storedTranscription(requested);
    const diarizer = rest.diarizer ?? settings.diarizer;
    const keyterms = meetingKeyterms(ownKeyterms, settings.keyterms);
    return {
      providerId,
      model: found.spec.model,
      options: {
        ...rest,
        ...(diarizer ? { diarizer } : {}),
        ...(keyterms.length > 0 ? { keyterms } : {}),
      },
      automatic:
        !requested.providerId &&
        deployment.pinned === null &&
        (!settings.transcription ||
          settings.transcription.providerId !== providerId ||
          settings.transcription.model !== found.spec.model),
    };
  }

  /**
   * A dictation is transcribed by the workspace's voice input: its preferred
   * provider, else the first ready one, as text without speakers, in the
   * language the dictation was started in (detected when none), listening for
   * the person's vocabulary when the model takes one. The version records the
   * provider and the model it runs; the worker may still fall over to another
   * provider that refused before hearing it. A dictation that named its
   * provider and model (a desktop shortcut's own model) runs on exactly that
   * one, or is refused when it isn't ready.
   */
  async function dictationChoice(
    actor: {
      workspaceId: string;
      accountId: string;
      subjectId: string;
    },
    recording: Recording,
  ): Promise<{ providerId: string; model: string; options: RecordingTranscriptionOptions }> {
    const voiceInput = await dictationPolicy(actor.workspaceId);
    const service = deps.transcription!;
    const language = recording.transcription?.language;
    const keyterms = recording.transcription?.keyterms;
    const heardWith = {
      ...(language ? { language } : {}),
      ...(keyterms && keyterms.length > 0 ? { keyterms } : {}),
    };
    const context = {
      workspaceId: actor.workspaceId,
      accountId: actor.accountId,
      subjectId: actor.subjectId,
    };
    const asked = recording.transcription?.providerId;
    if (asked) {
      await deployment.assertEligible?.(asked, actor);
      const named = dictationChoiceOf(deployment, asked, recording.transcription?.model);
      const ready = named ? await service.availableProviderIds?.(context) : null;
      if (!named || (ready && !ready.includes(named.id))) {
        throw new ApiHttpError(503, {
          code: "upstream_unavailable",
          message: "This dictation's transcription model isn't available right now.",
          retryable: true,
          details: { code: "model_unavailable", providerId: asked },
        });
      }
      return { providerId: named.id, model: named.model.model, options: heardWith };
    }
    const providerId = service.selectProvider
      ? await service.selectProvider({
          ...context,
          preferredProvider: voiceInput?.preferredProvider,
          fallbackEnabled: voiceInput?.fallbackEnabled,
        })
      : "host";
    if (!providerId) throw dictationUnavailable();
    const model =
      dictationProviders(deployment).find((provider) => provider.id === providerId)?.model.model ??
      "voice-input";
    return { providerId, model, options: heardWith };
  }

  /** The workspace's voice input settings, refusing when voice input can't run. */
  async function dictationPolicy(workspaceId: string) {
    const workspace = await getWorkspace(db, workspaceId);
    if (resolveWorkspaceVoiceInputEnabled(workspace?.settings) === false) {
      throw new ApiHttpError(403, {
        code: "forbidden",
        message: "Voice input is turned off for this workspace.",
        retryable: false,
        details: { code: "policy_blocked" },
      });
    }
    if (!deps.transcription) {
      throw dictationUnavailable();
    }
    return WorkspaceVoiceInputSettings.safeParse(workspace?.settings.voiceInput).data;
  }

  /**
   * The transcription a recording's next version uses, with who it is
   * billed to. A model the deployment pays for is admitted against the
   * payer's credits first, where credit billing is on, so a payer without
   * credits is refused before any audio is sent. When nobody chose that
   * model, a usable one the deployment doesn't pay for (a connected
   * subscription or the workspace's own key) runs instead. Otherwise a
   * meeting's refusal is returned, not thrown, so finalizing still ends
   * capture and stores a failed transcript that says why.
   */
  async function versionChoice(
    actor: {
      workspaceId: string;
      accountId: string;
      subjectId: string;
      creditAttribution: CreditDebitAttribution;
    },
    recording: Recording,
    requested: RecordingTranscriptionRequest,
  ): Promise<{
    providerId: string;
    model: string;
    options: RecordingTranscriptionOptions;
    creditAttribution: CreditDebitAttribution;
    /** The credit refusal a meeting's transcript can't start without fixing. */
    refused: ApiHttpError | null;
  }> {
    const { automatic, ...choice } =
      recording.purpose === "dictation"
        ? { ...(await dictationChoice(actor, recording)), automatic: false }
        : await transcriptionChoice(actor, requested);
    // EU-only: refused before the version exists, so no audio is ever sent.
    await deployment.assertRegion(
      choice.providerId,
      actor,
      recording.purpose === "dictation" ? "voice_input" : "meeting_transcription",
    );
    const provider = registry.get(choice.providerId);
    const spec = provider?.models.find((candidate) => candidate.model === choice.model);
    const creditsBilled =
      provider?.funding === "deployment" && voiceInputCreditBillingActive(deps.settings);
    // A meeting model the deployment pays for with no credit price would be
    // transcribed free while credits are billed, so it isn't served; legacy
    // billing accounts (CloudGeni) keep today's behaviour.
    const unpriced =
      recording.purpose !== "dictation" &&
      deployment.unpriced(choice.providerId, choice.model, actor.accountId);
    const refused = unpriced
      ? new ApiHttpError(503, {
          code: "upstream_unavailable",
          message: "This transcription model isn't available on this deployment.",
          retryable: false,
          details: { code: "model_unavailable", providerId: choice.providerId },
        })
      : creditsBilled && (recording.purpose === "dictation" || spec?.creditPricing)
        ? await creditRefusal(() =>
            deps.transcription?.admit?.({
              providerId: choice.providerId,
              accountId: actor.accountId,
              workspaceId: actor.workspaceId,
              attribution: actor.creditAttribution,
            }),
          )
        : null;
    if (refused && automatic) {
      const free = await meetingModelWithoutCreditsFor(deployment, {
        accountId: actor.accountId,
        workspaceId: actor.workspaceId,
        subjectId: actor.subjectId,
      });
      const found = free
        ? findRecordingTranscriptionModel(registry, free.providerId, free.model)
        : null;
      // Work that spends no credits still counts against a usage allowance
      // that prices it at list price; a used-up one is the refusal instead.
      const overAllowance =
        free && found
          ? await admitRecordingUsage(actor).then(
              () => null,
              (error: unknown) => {
                if (error instanceof ApiHttpError) return error;
                throw error;
              },
            )
          : null;
      if (overAllowance) {
        return { ...choice, creditAttribution: actor.creditAttribution, refused: overAllowance };
      }
      if (free && found) {
        return {
          ...choice,
          providerId: free.providerId,
          model: found.spec.model,
          creditAttribution: actor.creditAttribution,
          refused: null,
        };
      }
    }
    // A dictation is the composer's: it shows the refusal where the person typed.
    if (refused && recording.purpose === "dictation") throw refused;
    return { ...choice, creditAttribution: actor.creditAttribution, refused };
  }

  async function startTranscript(
    accountId: string,
    recording: Recording,
    versionId: string,
  ): Promise<void> {
    await deps.workflowClient.startRecordingWorkflow?.({
      kind: "transcript",
      accountId,
      workspaceId: recording.workspaceId,
      recordingId: recording.id,
      versionId,
      ownerSubjectId: recording.ownerSubjectId,
    });
  }

  /** Never fails the upload: without it the speakers are only found after the end. */
  async function startSpeakerScan(
    actor: { workspaceId: string; subjectId: string; accountId: string },
    recordingId: string,
  ): Promise<void> {
    try {
      const recording = await getRecording(db, { ...actor, recordingId });
      if (recording.purpose !== "meeting" || recording.state !== "capturing") return;
      await deps.workflowClient.startRecordingSpeakerScan?.({
        accountId: actor.accountId,
        workspaceId: recording.workspaceId,
        recordingId,
        ownerSubjectId: recording.ownerSubjectId,
      });
    } catch (error) {
      observability?.warn("couldn't start telling a meeting's speakers apart while it records", {
        workspaceId: actor.workspaceId,
        recordingId,
        error: error instanceof Error ? error.message.slice(0, 500) : String(error),
      });
    }
  }

  /** The live model a request names, else the provider's first, else the deployment's. */
  function liveModelChoice(requested: {
    providerId?: string | undefined;
    model?: string | undefined;
  }) {
    const fallback = deployment.liveDefault;
    const providerId = requested.providerId ?? fallback?.providerId;
    const model =
      requested.model ??
      (requested.providerId
        ? registry.get(requested.providerId)?.models.find((spec) => spec.capabilities.live)?.model
        : fallback?.model);
    // A pinned deployment sends audio only to its one provider, or to the
    // live model its operator named.
    const allowed =
      !deployment.pinned ||
      deployment.pinned.providerId === providerId ||
      (fallback !== null && fallback.providerId === providerId && fallback.model === model);
    const found =
      providerId && model && allowed
        ? findRecordingTranscriptionModel(registry, providerId, model, "live")
        : null;
    if (!found) {
      throw new ApiHttpError(400, {
        code: "validation_failed",
        message: "This live transcription model is not offered here.",
        retryable: false,
        details: { code: "unknown_model", providerId: providerId ?? null, model: model ?? null },
      });
    }
    return found;
  }

  return {
    admitRecordingUsage,
    transcriptionChoice,
    dictationPolicy,
    versionChoice,
    startTranscript,
    startSpeakerScan,
    liveModelChoice,
  };
}

export type RecordingChoices = ReturnType<typeof createRecordingChoices>;

export function registerRecordingModelRoutes(
  app: Hono,
  deps: ApiRouteDeps,
  helpers: RecordingRouteContext,
): void {
  const { db } = deps;
  const { deployment, registry, actorFor, liveChargedInCredits } = helpers;
  app.get("/v1/workspaces/:workspaceId/recording-models", async (c) => {
    const actor = await actorFor(c, "sessions:read");
    const workspace = await getWorkspace(db, actor.workspaceId);
    const recordingSettings = resolveWorkspaceRecordingSettings(workspace?.settings);
    const defaults = await meetingModelFor(
      deployment,
      recordingSettings.transcription,
      {
        accountId: actor.accountId,
        workspaceId: actor.workspaceId,
        subjectId: actor.subjectId,
      },
      true,
    );
    const pinned = deployment.pinned;
    const liveDefault = deployment.liveDefault;
    const offered = pinned
      ? [
          registry.get(pinned.providerId)!,
          ...(liveDefault && liveDefault.providerId !== pinned.providerId
            ? [registry.get(liveDefault.providerId)!]
            : []),
        ]
      : [...registry.values()];
    const scope = {
      accountId: actor.accountId,
      workspaceId: actor.workspaceId,
      subjectId: actor.subjectId,
    };
    // Per provider: whether it serves this workspace, and whether EU-only
    // inference lets it, for meetings and for the live transcript (whose
    // client connects to the provider itself). A failed EU-only read fails
    // the request; it never becomes a wrong label.
    const perProvider = new Map(
      await Promise.all(
        offered.map(async (provider) => {
          const hasLive = provider.models.some((spec) => spec.capabilities.live);
          const [available, liveAvailable, region, liveRegion] = await Promise.all([
            deployment.available(provider.id, scope),
            hasLive
              ? deployment.available(provider.id, scope, "live_transcription")
              : Promise.resolve(false),
            deployment.regionAllowed(provider.id, actor),
            hasLive
              ? deployment.regionAllowed(provider.id, actor, "live_transcription")
              : Promise.resolve(true),
          ]);
          return [provider.id, { available, liveAvailable, region, liveRegion }] as const;
        }),
      ),
    );
    // The models a meeting can use: each places every word in time, or the
    // deployment does it for them. Live models stream the live transcript;
    // a pinned deployment offers its own provider's and the one its operator
    // named, as the live session route does.
    const models: RecordingTranscriptionModel[] = offered.flatMap((provider) =>
      provider.models.flatMap((spec) => {
        const meeting =
          spec.capabilities.batch &&
          (!pinned || (provider.id === pinned.providerId && spec.model === pinned.model)) &&
          speechToTextServesMeetings(deployment, spec);
        const live =
          spec.capabilities.live &&
          (!pinned ||
            provider.id === pinned.providerId ||
            (liveDefault?.providerId === provider.id && liveDefault.model === spec.model));
        if (!meeting && !live) return [];
        const state = perProvider.get(provider.id);
        // Each entry offers what the region allows; with nothing left it
        // stays listed, switched off, so clients show "Not supported in EU".
        const meetingRegion = meeting && state?.region !== false;
        const liveRegion = live && state?.liveRegion !== false;
        const restricted = !meetingRegion && !liveRegion;
        // A deployment-paid model with no credit price isn't served while
        // credits are billed (legacy billing accounts excepted).
        const unpriced = deployment.unpriced(provider.id, spec.model, actor.accountId);
        // The same test the worker charges meetings by; a live-only model is
        // never charged to a legacy billing account.
        const chargedInCredits = Boolean(
          provider.funding === "deployment" &&
          voiceInputCreditBillingActive(deps.settings) &&
          spec.creditPricing &&
          (meeting || liveChargedInCredits(provider, actor.accountId)),
        );
        return [
          {
            providerId: provider.id,
            providerName: provider.name,
            model: spec.model,
            name: spec.name,
            available:
              restricted || unpriced
                ? false
                : ((meetingRegion ? state?.available : state?.liveAvailable) ?? false),
            ...(restricted
              ? { unavailableReason: REGION_RESTRICTED }
              : unpriced
                ? { unavailableReason: "unpriced" as const }
                : {}),
            funding: provider.funding,
            capabilities: restricted
              ? { ...spec.capabilities, batch: meeting, live }
              : { ...spec.capabilities, batch: meetingRegion, live: liveRegion },
            // A price only where this workspace pays it: its own key, or credits
            // charged for a deployment's model. Otherwise the hour costs it nothing.
            usdPerHour:
              provider.funding === "workspace_key" || chargedInCredits ? spec.usdPerHour : null,
            chargedInCredits,
          },
        ];
      }),
    );
    const voiceInput = WorkspaceVoiceInputSettings.safeParse(workspace?.settings.voiceInput).data;
    const liveModels = models.filter((model) =>
      offered.some(
        (provider) =>
          provider.id === model.providerId &&
          provider.models.some((spec) => spec.model === model.model && spec.capabilities.live),
      ),
    );
    const liveRegionRestricted =
      liveModels.length > 0 &&
      liveModels.every((model) => perProvider.get(model.providerId)?.liveRegion === false);
    const preferred = voiceInput?.preferredProvider
      ? dictationProviders(deployment).find(
          (provider) =>
            provider.id ===
            (voiceInput.preferredProvider === "azure-mai"
              ? "azure-speech"
              : voiceInput.preferredProvider),
        )
      : undefined;
    const dictationDefault = deployment.pinned
      ? deployment.pinned
      : preferred
        ? { providerId: preferred.id, model: preferred.model.model }
        : null;
    return c.json({
      models,
      default: defaults,
      dictationDefault,
      pinned: !!deployment.pinned,
      language: recordingSettings.language ?? null,
      // Recorders don't start it where EU-only inference refuses every live route.
      liveTranscript: recordingSettings.liveTranscript === true && !liveRegionRestricted,
    });
  });
}
