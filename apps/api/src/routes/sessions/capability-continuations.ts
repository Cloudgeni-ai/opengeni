import {
  type AccessGrant,
  ContinueAfterCapabilitySetupRequest,
  type ContinueAfterCapabilitySetupResponse,
  connectionCardNoticeKey,
} from "@opengeni/contracts";
import {
  CONNECTED_MACHINE_CAPABILITY_ID,
  buildCapabilityCatalog,
  integrationDefinitionIdFromCapabilityId,
  requireAccessGrant,
  workflowIdForSession,
} from "@opengeni/core";
import {
  appendSessionEventsIfLatestAuthCard,
  enqueueCapabilitySetupContinuation,
  getConnectionMetadata,
  getProviderConnectionHomeWorkspace,
  getSessionForSubject,
  latestCapabilityAuthNotice,
  latestConnectionAuthNotice,
  listAttachedBrowserDevices,
  listInboxItems,
} from "@opengeni/db";
import { appendAndPublishEvents, publishDurableSessionEvents } from "@opengeni/events";
import type { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { attachedBrowserViewer } from "../../attached-browser-viewer";
import { capabilitySetupReadiness } from "../../capability-setup-readiness";
import {
  type ConnectionCardWithdrawalKey,
  connectionCardWithdrawals,
} from "../../connection-card-withdrawals";
import { isAgentActingAsPerson } from "../../http/acting-person";
import { ApiHttpError } from "../../http/api-error";
import { parseRequestJson } from "../../http/request-body";
import {
  PLUGIN_CAPABILITY_ID_PREFIX,
  marketplacePluginCapabilityItem,
} from "../../integrations/marketplace-plugin-catalog";
import { integrationDefinitionSetupItem } from "../../mcp/integration-definition-capabilities";
import { compactSessionResponse, withEffectivePolicy } from "./projection";
import type { SessionRouteDeps, SessionRouteHelpers } from "./route-context";

/** How long after a chat began waiting a card found already done still continues its agent. */
const ALREADY_DONE_CONTINUE_WINDOW_MS = 24 * 60 * 60 * 1000;

/** The chat still waits on the card: its next view sends the request again. */
function alreadyDoneSettleRetryError(): ApiHttpError {
  return new ApiHttpError(503, {
    code: "upstream_unavailable",
    message: "The chat's wait could not be cleared. Try again.",
    retryable: true,
  });
}

/** The notices a finished card may have opened, by every name its continuation knows. */
function connectionCardNoticeKeys(
  payload: ContinueAfterCapabilitySetupRequest,
  target: { capabilityId: string; endpointUrl?: string | undefined },
  askedScopes: readonly string[],
): ConnectionCardWithdrawalKey[] {
  const keys = new Map<string, boolean>();
  if ("connectionId" in payload) {
    // The account works again, and holds the access this card asked for:
    // other chats' cards for the same reconnect or the same access are done.
    keys.set(
      connectionCardNoticeKey({ providerDomain: "", connectionId: payload.connectionId }),
      true,
    );
    if (askedScopes.length)
      keys.set(
        connectionCardNoticeKey({
          providerDomain: "",
          connectionId: payload.connectionId,
          reason: "insufficient_scope",
          scopes: askedScopes,
        }),
        true,
      );
  } else
    keys.set(
      connectionCardNoticeKey({ providerDomain: "", capability: { id: target.capabilityId } }),
      false,
    );
  if (target.endpointUrl)
    keys.set(
      connectionCardNoticeKey({
        providerDomain: "",
        setupRequest: { endpointUrl: target.endpointUrl },
      }),
      false,
    );
  return [...keys].map(([key, accountWide]) => ({ key, accountWide }));
}

export function registerCapabilityContinuationRoutes(
  app: Hono,
  deps: SessionRouteDeps,
  helpers: SessionRouteHelpers,
): void {
  const { settings, db, bus, workflowClient } = deps;
  const { relatedSessionAccessFor } = helpers;
  // The person finished setup from a capability card the agent posted. Wake
  // the agent once per card so it continues the request that needed it, also
  // when they wrote something in between, unless the capability is not usable
  // in this chat yet. Every skip is a normal 200 outcome.
  /**
   * What a continuation for a reconnected account names, or null while the
   * account is not active with the access its latest card asked for.
   */
  async function reconnectedAccountContinuationTarget(
    workspaceId: string,
    sessionId: string,
    connectionId: string,
    grant: { subjectId: string; accountId: string },
  ): Promise<
    | {
        capabilityId: string;
        capabilityName: string;
        toolsVerified: false;
        connectionId: string;
        /** The more access the card asked for, which the account now holds. */
        askedScopes: string[];
        /** The card the account's readiness was checked against. */
        cardEventId: string;
      }
    | "no_card"
    | null
  > {
    const card = await latestConnectionAuthNotice(db, { workspaceId, sessionId, connectionId });
    if (!card) return "no_card";
    // A personal account may live in the workspace it was first added in.
    const home =
      (await getProviderConnectionHomeWorkspace(
        db,
        workspaceId,
        connectionId,
        grant.subjectId,
      ).catch(() => null)) ?? workspaceId;
    const connection = await getConnectionMetadata(db, home, connectionId, grant.subjectId);
    if (!connection || connection.status !== "active") return null;
    const asked = Array.isArray(card.payload.scopes)
      ? card.payload.scopes.filter((scope): scope is string => typeof scope === "string")
      : [];
    if (
      card.payload.reason === "insufficient_scope" &&
      !asked.every((scope) => connection.grantedScopes.includes(scope))
    )
      return null;
    const serverId =
      typeof card.payload.canonicalServerId === "string"
        ? card.payload.canonicalServerId
        : typeof card.payload.serverId === "string"
          ? card.payload.serverId
          : connection.providerDomain;
    const catalog = await buildCapabilityCatalog({
      db,
      workspaceId,
      settings,
      subjectId: grant.subjectId,
      accountId: grant.accountId,
    }).catch(() => null);
    const item = catalog?.items.find((entry) => entry.tools.some((tool) => tool.id === serverId));
    return {
      capabilityId: item?.id ?? serverId,
      capabilityName: item?.name ?? connection.providerDomain,
      toolsVerified: false,
      connectionId,
      askedScopes: card.payload.reason === "insufficient_scope" ? asked : [],
      cardEventId: card.id,
    };
  }

  /** Whether the person has a Chrome linked to this workspace that the agent can use. */
  async function personHasLinkedChrome(grant: AccessGrant, workspaceId: string): Promise<boolean> {
    const devices = await listAttachedBrowserDevices(db, {
      ...(await attachedBrowserViewer(deps, grant, workspaceId)),
      includeDisconnected: false,
    }).catch(() => null);
    return (
      devices?.devices.some(
        (device) => device.state === "connected" && device.capabilities.debuggerAttachment,
      ) ?? false
    );
  }

  /**
   * Withdraw a finished card's open notices in this chat and the person's
   * others. A key naming one account reaches the person's chats anywhere; a
   * capability or server is set up per workspace, so its key stays in this one.
   */
  async function withdrawConnectionCardNotices(
    person: { accountId: string; subjectId: string },
    workspaceId: string,
    sessionId: string,
    keys: readonly ConnectionCardWithdrawalKey[],
  ): Promise<void> {
    const sessions = connectionCardWithdrawals(
      { workspaceId, sessionId },
      keys,
      await listInboxItems(db, person),
    );
    for (const [id, entry] of sessions) {
      await appendAndPublishEvents(
        db,
        bus,
        entry.workspaceId,
        id,
        [...entry.keys].map((key) => ({
          type: "session.notification.withdrawn" as const,
          payload: { key },
        })),
      ).catch(() => undefined);
    }
  }

  app.post(
    "/v1/workspaces/:workspaceId/sessions/:sessionId/capability-continuations",
    async (c) => {
      const workspaceId = c.req.param("workspaceId");
      const sessionId = c.req.param("sessionId");
      // Stands in for the person's own "done": only that person, present in a
      // client, may send it; never an agent.
      if (isAgentActingAsPerson(c)) {
        throw new ApiHttpError(403, {
          code: "forbidden",
          message: "Only the person who finished setup can continue the request.",
          retryable: false,
        });
      }
      const grant = await requireAccessGrant(c, deps, workspaceId, "sessions:control");
      if (grant.principalKind === "agent_attempt") {
        throw new ApiHttpError(403, {
          code: "forbidden",
          message: "Only the person who finished setup can continue the request.",
          retryable: false,
        });
      }
      const payload = await parseRequestJson(c, ContinueAfterCapabilitySetupRequest);
      const alreadyDone = payload.alreadyDone === true;
      const session = await getSessionForSubject(
        db,
        workspaceId,
        sessionId,
        grant.subjectId,
        relatedSessionAccessFor(c),
      );
      if (!session) throw new HTTPException(404, { message: "session not found" });
      // Nothing waits on the person here: a card that found its setup done
      // has nothing to settle, so answer before reading the catalog.
      if (alreadyDone && !session.awaitingConnectionSince)
        return c.json({
          outcome: "not_needed",
          reason: "not_waiting",
        } satisfies ContinueAfterCapabilitySetupResponse);
      if ("capabilityId" in payload && payload.capabilityId === CONNECTED_MACHINE_CAPABILITY_ID) {
        // The Chrome card continues through its own message. Once the
        // person's Chrome is linked, this chat no longer waits on them for it,
        // whatever the agent does next. Only this chat: a machine card
        // elsewhere has the same key and may still need a computer.
        // Chrome and computer requests share that key, so clear it only while
        // the chat's latest machine request is the Chrome one; a newer
        // computer request keeps waiting until a computer is allowed.
        const latest = await latestCapabilityAuthNotice(db, {
          workspaceId,
          sessionId,
          capabilityId: CONNECTED_MACHINE_CAPABILITY_ID,
        }).catch(() => null);
        // Only the person whose turn asked for their Chrome (the chat's
        // creator when no person started that turn) can clear it, and only
        // while the chat still waits on the person for a machine.
        const machineKey = connectionCardNoticeKey({
          providerDomain: "",
          capability: { id: CONNECTED_MACHINE_CAPABILITY_ID },
        });
        if (
          latest?.payload.purpose === "chrome" &&
          latest.awaitingConnectionKeys.includes(machineKey) &&
          latest.askedBySubjectId === grant.subjectId &&
          (await personHasLinkedChrome(grant, workspaceId))
        ) {
          await appendAndPublishEvents(db, bus, workspaceId, sessionId, [
            {
              type: "session.notification.withdrawn" as const,
              payload: { key: machineKey },
            },
          ]);
        }
        return c.json({
          outcome: "not_needed",
          reason: "not_applicable",
        } satisfies ContinueAfterCapabilitySetupResponse);
      }
      let askedScopes: string[] = [];
      // For an account's card, the card its readiness was checked against.
      let readinessCardId: string | null = null;
      let target: {
        capabilityId: string;
        capabilityName: string;
        toolsVerified: boolean;
        connectionId?: string;
        endpointUrl?: string;
      };
      if ("connectionId" in payload) {
        // A connected account's own card: the person reconnected it or gave it
        // more access. Continue once the account is active and holds what the
        // card asked for; otherwise the next tool call would only stop again.
        const ready = await reconnectedAccountContinuationTarget(
          workspaceId,
          sessionId,
          payload.connectionId,
          grant,
        );
        if (!ready) {
          return c.json({
            outcome: "not_needed",
            reason: "not_ready",
          } satisfies ContinueAfterCapabilitySetupResponse);
        }
        if (ready === "no_card") {
          return c.json({
            outcome: "not_needed",
            reason: "no_card",
          } satisfies ContinueAfterCapabilitySetupResponse);
        }
        const { askedScopes: readyScopes, cardEventId, ...readyTarget } = ready;
        askedScopes = readyScopes;
        readinessCardId = cardEventId;
        target = readyTarget;
      } else {
        // A reviewed integration's card stands for the person's own connected
        // instances of it, which the workspace catalog does not list.
        const integration = integrationDefinitionIdFromCapabilityId(payload.capabilityId) !== null;
        // A plugin's card stands for its installation in this workspace.
        const plugin = payload.capabilityId.startsWith(PLUGIN_CAPABILITY_ID_PREFIX);
        const [item, withPolicy] = await Promise.all([
          integration
            ? integrationDefinitionSetupItem(
                db,
                settings,
                workspaceId,
                grant.subjectId,
                payload.capabilityId,
              )
            : plugin
              ? marketplacePluginCapabilityItem(db, workspaceId, payload.capabilityId, settings)
              : buildCapabilityCatalog({
                  db,
                  workspaceId,
                  settings,
                  subjectId: grant.subjectId,
                  accountId: grant.accountId,
                }).then((catalog) =>
                  catalog.items.find((entry) => entry.id === payload.capabilityId),
                ),
          withEffectivePolicy(
            deps,
            workspaceId,
            grant.subjectId,
            session,
            compactSessionResponse(c),
          ),
        ]);
        const readiness = capabilitySetupReadiness(payload.capabilityId, item, withPolicy);
        if (!item || (readiness !== "ready" && readiness !== "assumed_ready")) {
          return c.json({
            outcome: "not_needed",
            reason: readiness === "not_applicable" ? "not_applicable" : "not_ready",
          } satisfies ContinueAfterCapabilitySetupResponse);
        }
        target = {
          capabilityId: item.id,
          capabilityName: item.name,
          toolsVerified: readiness === "ready",
          // A server the agent asked to add was carded before it existed.
          ...("endpointUrl" in item && item.kind === "mcp" && item.endpointUrl
            ? { endpointUrl: item.endpointUrl }
            : {}),
        };
      }
      const noticeKeys = connectionCardNoticeKeys(payload, target, askedScopes);
      // When the card a found-done view settles was posted, and which it is.
      let cardPostedAt: string | null = null;
      let matchedCard: Parameters<typeof appendSessionEventsIfLatestAuthCard>[3] | null = null;
      if (alreadyDone) {
        // The card found setup already done when it loaded: finished in another
        // window, on another device, or after the card was closed. Settle it
        // only while this chat still waits on it, and only for the person it
        // asked; anyone else viewing a shared chat leaves it as it is. A failed
        // lookup answers as an error, which the card retries on its next view.
        const card = await latestCapabilityAuthNotice(db, {
          workspaceId,
          sessionId,
          capabilityId: target.capabilityId,
          ...(target.endpointUrl ? { endpointUrl: target.endpointUrl } : {}),
          ...("connectionId" in payload ? { connectionId: payload.connectionId } : {}),
        });
        // A newer card for the account landed after its readiness was
        // checked (it may ask for more access): check again on the next view.
        if (card && readinessCardId !== null && card.id !== readinessCardId)
          return c.json({
            outcome: "not_needed",
            reason: "not_ready",
          } satisfies ContinueAfterCapabilitySetupResponse);
        // The card's own notice, by the key it opened (a reconnect card for
        // a capability is keyed by the capability, an account's by the account).
        const cardCapabilityId = (card?.payload.capability as { id?: unknown } | undefined)?.id;
        if (card) {
          const ownKey = connectionCardNoticeKey({
            ...(card.payload as Omit<
              Parameters<typeof connectionCardNoticeKey>[0],
              "providerDomain"
            >),
            providerDomain:
              typeof card.payload.providerDomain === "string" ? card.payload.providerDomain : "",
          });
          if (!noticeKeys.some((entry) => entry.key === ownKey))
            noticeKeys.push({ key: ownKey, accountWide: false });
        }
        if (!card || !noticeKeys.some((entry) => card.awaitingConnectionKeys.includes(entry.key)))
          return c.json({
            outcome: "not_needed",
            reason: "no_card",
          } satisfies ContinueAfterCapabilitySetupResponse);
        if (card.askedBySubjectId !== grant.subjectId)
          return c.json({
            outcome: "not_needed",
            reason: "not_requester",
          } satisfies ContinueAfterCapabilitySetupResponse);
        cardPostedAt = card.occurredAt;
        matchedCard = {
          eventId: card.id,
          capabilityId: target.capabilityId,
          ...(target.endpointUrl ? { endpointUrl: target.endpointUrl } : {}),
          ...("connectionId" in payload ? { connectionId: payload.connectionId } : {}),
          // An account's card keyed by a capability clears that key only
          // while no newer card for the capability (another account) uses it.
          ...("connectionId" in payload && typeof cardCapabilityId === "string"
            ? { ownCapabilityId: cardCapabilityId }
            : {}),
        };
      }
      // The card is done: it no longer needs the person, here or in another
      // chat that asked for the same account, whatever the agent does next.
      // A card that found it already done settles its own chat only, and
      // only after the agent's continuation is durably queued: a failure
      // before then leaves the wait in place for the next view to retry.
      if (!alreadyDone)
        await withdrawConnectionCardNotices(
          { accountId: grant.accountId, subjectId: grant.subjectId },
          workspaceId,
          sessionId,
          noticeKeys,
        ).catch(() => undefined);
      // True once this chat no longer waits on the card; false when clearing
      // failed, which the route reports as retryable so the next view retries.
      // Cleared only while the matched card is still the chat's latest for
      // it: a newer card asking for the same thing keeps its own wait.
      const settleThisChat = async () => {
        if (!matchedCard) return true;
        try {
          const events = await appendSessionEventsIfLatestAuthCard(
            db,
            workspaceId,
            sessionId,
            matchedCard,
            noticeKeys.map((entry) => ({
              type: "session.notification.withdrawn" as const,
              payload: { key: entry.key },
            })),
          );
          await publishDurableSessionEvents(bus, workspaceId, sessionId, events).catch(
            () => undefined,
          );
          return true;
        } catch {
          return false;
        }
      };
      // A card older than a day is only cleared: opening an old chat never
      // starts its agent on a task the person has likely moved on from. The
      // card's own age counts, not the chat's oldest wait.
      if (cardPostedAt && Date.now() - Date.parse(cardPostedAt) > ALREADY_DONE_CONTINUE_WINDOW_MS) {
        if (!(await settleThisChat())) throw alreadyDoneSettleRetryError();
        return c.json({
          outcome: "not_needed",
          reason: "not_waiting",
        } satisfies ContinueAfterCapabilitySetupResponse);
      }
      const result = await enqueueCapabilitySetupContinuation(db, {
        accountId: grant.accountId,
        workspaceId,
        sessionId,
        ...target,
        requesterSubjectId: grant.subjectId,
        // Only the card checked above: a newer one is checked on the next view.
        ...(matchedCard ? { cardEventId: matchedCard.eventId } : {}),
      });
      // A newer card replaced the matched one: nothing was queued or cleared,
      // and the card asks again (its readiness is checked then).
      if (result.outcome === "not_needed" && result.reason === "not_ready")
        return c.json({
          outcome: "not_needed",
          reason: "not_ready",
        } satisfies ContinueAfterCapabilitySetupResponse);
      // Queued, already queued or not needed: this card's wait is settled
      // either way. The continuation is deduped per card, so a retry after a
      // failed withdrawal queues nothing new; the wake below still runs.
      const settled = alreadyDone ? await settleThisChat() : true;
      if (result.outcome === "not_needed") {
        if (!settled) throw alreadyDoneSettleRetryError();
        return c.json({
          outcome: "not_needed",
          reason: result.reason,
        } satisfies ContinueAfterCapabilitySetupResponse);
      }
      if (result.events.length > 0) {
        await publishDurableSessionEvents(bus, workspaceId, sessionId, result.events);
      }
      if (result.shouldWake && result.workflowWakeRevision !== null) {
        await workflowClient.wakeSessionWorkflow({
          accountId: grant.accountId,
          workspaceId,
          sessionId,
          workflowId: result.temporalWorkflowId ?? workflowIdForSession(sessionId),
          wakeRevision: result.workflowWakeRevision,
        });
      }
      if (!settled) throw alreadyDoneSettleRetryError();
      return c.json({
        outcome: result.outcome,
        updateId: result.update.id,
      } satisfies ContinueAfterCapabilitySetupResponse);
    },
  );
}
