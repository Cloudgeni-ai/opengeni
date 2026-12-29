import * as z from "zod/v4";
import {
  CODEX_CLIENT_VERSION,
  type CodexFetch,
  type CodexRateLimitResetCredit,
  type CodexRateLimitResetCreditsDetails,
  consumeCodexRateLimitResetCredit,
  fetchCodexRateLimitResetCredits,
} from "@opengeni/codex";
import { type ApiRouteDeps, requireAccessGrant } from "@opengeni/core";
import {
  abandonCodexResetRedemptionBeforeProvider,
  adoptCodexResetRedemptionAttempt,
  buildSubscriptionCoreCodexConnectionTokenResolver,
  buildSubscriptionCoreCodexOperationFetch,
  claimCodexResetRedemption,
  completeSubscriptionCoreCodexResetRedemption,
  deliverSubscriptionCoreCodexWake,
  fenceCodexResetRedemptionSend,
  fenceSubscriptionCoreCodexResetCredit,
  getCodexResetRedemptionAttempt,
  getSubscriptionCoreCodexWorkspaceProjection,
  readSubscriptionCoreCodexResetAuthority,
  releaseCodexResetRedemptionClaim,
  resolveOrganizationCodexRedemptionWorkspace,
  resolveSubscriptionCoreCodexConnectionId,
  subscriptionCoreCodexResetAuthority,
  subscriptionCoreCodexResetCreditFence,
} from "@opengeni/db";
import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import {
  signCodexRedemptionConfirmation,
  verifyCodexRedemptionConfirmation,
} from "../../codex-redemption-security";
import {
  agentActingAsPersonBeforeGrantCheck,
  isAgentActingAsPerson,
} from "../../http/acting-person";
import { requireSameOriginBrowserMutation } from "../../http/browser-mutation-origin";
import { parseRequestBody } from "../../http/request-body";
import {
  type ManagedCookieHuman,
  type RedemptionTarget,
  actionableCredit,
  agentHuman,
  asRedemptionHuman,
  coreCodexConnectionScope,
  managedCookieHuman,
  requireOrganizationCodexHuman,
} from "./authority";

const CODEX_REDEMPTION_CONFIRMATION_SECONDS = 5 * 60;

const CODEX_REDEMPTION_CONFIRMATION = "REDEEM_USAGE_LIMIT_RESET";

const redemptionPrepareBody = z.object({
  attemptId: z.string().uuid(),
  creditId: z.string().min(1).max(1024),
});

/**
 * The browser sends the token its prepare step minted and the typed
 * confirmation; an agent sends neither (see coreCodexResetRedeem), and one it
 * still sends is ignored.
 */
const redemptionBody = redemptionPrepareBody.extend({
  confirmationToken: z.string().min(1).max(8192).optional(),
  confirmation: z.string().max(256).optional(),
});

export async function requireRedemptionHuman(
  c: Context,
  deps: ApiRouteDeps,
  workspaceId: string,
): Promise<{ human: ManagedCookieHuman; accountId: string }> {
  if (deps.settings.productAccessMode !== "managed") {
    throw new HTTPException(403, {
      message: "reset redemption requires managed product mode",
    });
  }
  // An agent the person signed in (organization MCP) acts as that person and
  // may redeem in one request (coreCodexResetRedeem), within the same
  // exact-person grant check below. Its attempts bind to a stable per-person
  // agent hash, which can never equal a browser session hash.
  const agent = isAgentActingAsPerson(c) ? agentActingAsPersonBeforeGrantCheck(c) : null;
  if (!agent) {
    // Normal managed auth prefers a bearer over a cookie. This irreversible
    // route rejects the header before grant resolution so an API key or
    // delegated token can never borrow a browser cookie that happens to ride
    // along. Exact JSON content type plus Origin and Fetch Metadata fail closed.
    if (c.req.header("authorization")) {
      throw new HTTPException(403, {
        message: "authorization bearer is not allowed for redemption",
      });
    }
    requireSameOriginBrowserMutation(c, deps);
  }
  const human: ManagedCookieHuman | null = agent
    ? await agentHuman(agent.subjectId)
    : await managedCookieHuman(c, deps);
  if (!human) {
    throw new HTTPException(401, {
      message: "managed browser session required",
    });
  }
  const grant = await requireAccessGrant(c, deps, workspaceId, "connections:write");
  if (grant.subjectId !== human.subjectId) {
    throw new HTTPException(403, {
      message: "managed browser identity mismatch",
    });
  }
  return { human, accountId: grant.accountId };
}

function freshActionableCredit(
  details: CodexRateLimitResetCreditsDetails,
  creditId: string,
): CodexRateLimitResetCredit | null {
  // `availableCount` counts available credits, while the provider detail array
  // may also retain redeeming/redeemed rows. Compare only available detail rows
  // (matching Codex v0.144.6's picker); missing/capped detail and unknown enums
  // are never first-call authority.
  const availableDetailCount = details.credits.filter(
    (credit) => credit.status === "available",
  ).length;
  if (
    details.availableCount !== availableDetailCount ||
    details.credits.some((credit) => credit.resetType === "unknown" || credit.status === "unknown")
  ) {
    return null;
  }
  const credit = details.credits.find((candidate) => candidate.id === creditId);
  return credit && actionableCredit(credit) ? credit : null;
}

// ---------------------------------------------------------------------------
// Reset credits and the overview on the shared subscription core (M3 PR 2c).
// Same routes, payloads, HMAC confirmation, single-use ledger fences and
// ambiguous-outcome recovery as the historical handlers; authority is the
// design 6.3 rule enforced by `subscription_codex_reset_authority` (an
// organization administrator or an administrator of the managing workspace,
// from a same-origin managed browser or an agent acting as them), and the
// credential is read and refreshed through the core connection seam.

type CoreRedemptionInput = {
  human: ManagedCookieHuman;
  accountId: string;
  /** The workspace whose redemption ledger files the attempt. */
  workspaceId: string;
  credentialId: string;
};

/**
 * Canonical core connection for a route id (canonical or legacy alias) in the
 * workspace's pool. An organization account is redeemable only by an
 * organization administrator (M3 PR 3b); everyone else gets the legacy 409.
 */
async function coreRedemptionTarget(deps: ApiRouteDeps, input: CoreRedemptionInput) {
  const canonical = z.uuid().safeParse(input.credentialId).success
    ? await resolveSubscriptionCoreCodexConnectionId(deps.db, {
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        connectionId: input.credentialId,
      })
    : null;
  const { accounts } = await getSubscriptionCoreCodexWorkspaceProjection(deps.db, input);
  const account = canonical ? accounts.find((candidate) => candidate.id === canonical) : undefined;
  if (!canonical || !account) throw new HTTPException(404, { message: "codex account not found" });
  return { credentialId: canonical, account };
}

async function workspaceRedemptionTarget(
  deps: ApiRouteDeps,
  input: CoreRedemptionInput,
): Promise<RedemptionTarget> {
  const { credentialId, account } = await coreRedemptionTarget(deps, input);
  const scope = coreCodexConnectionScope(input, input.human.subjectId);
  return {
    credentialId,
    organizationManaged: account.source === "organization",
    provider: () => ({
      getToken: () =>
        buildSubscriptionCoreCodexConnectionTokenResolver(
          deps.db,
          deps.settings,
          scope,
          credentialId,
          null,
        ).getToken(),
      fetch: buildSubscriptionCoreCodexOperationFetch(
        deps.db,
        scope,
        null,
        credentialId,
        (deps.codexFetch ?? fetch) as CodexFetch,
      ),
    }),
  };
}

function organizationManagedRedemption(): never {
  throw new HTTPException(409, {
    message: "organization Codex subscriptions are managed in Organization settings",
  });
}

/**
 * An organization administrator redeeming from the organization's Models
 * page: the person in their own managed browser, or an agent acting as them
 * (never an API key or a delegated bearer), and the workspace whose ledger
 * files the attempt. An agent's attempts bind to its stable per-person
 * stand-in session, which never equals a browser session.
 */
export async function requireOrganizationRedemptionHuman(
  c: Context,
  deps: ApiRouteDeps,
  organizationId: string,
): Promise<{ human: ManagedCookieHuman; workspaceId: string }> {
  if (deps.settings.productAccessMode !== "managed") {
    throw new HTTPException(403, { message: "reset redemption requires managed product mode" });
  }
  const agent = isAgentActingAsPerson(c);
  if (!agent && c.req.header("authorization")) {
    throw new HTTPException(403, {
      message: "authorization bearer is not allowed for redemption",
    });
  }
  requireSameOriginBrowserMutation(c, deps);
  const browser = agent ? null : await managedCookieHuman(c, deps);
  if (!agent && !browser) {
    throw new HTTPException(401, { message: "managed browser session required" });
  }
  const human = await requireOrganizationCodexHuman(c, deps, organizationId);
  if (browser && human.subjectId !== browser.subjectId) {
    throw new HTTPException(403, { message: "managed browser identity mismatch" });
  }
  const workspaceId = await resolveOrganizationCodexRedemptionWorkspace(deps.db, {
    organizationId,
    actorSubjectId: human.subjectId,
  });
  if (!workspaceId) {
    throw new HTTPException(409, {
      message: "create a workspace first: usage limit reset redemptions are recorded in one",
    });
  }
  return { human, workspaceId };
}

export async function coreCodexResetPrepare(
  c: Context,
  deps: ApiRouteDeps,
  input: CoreRedemptionInput,
  resolveTarget: () => Promise<RedemptionTarget> = () => workspaceRedemptionTarget(deps, input),
) {
  c.header("cache-control", "no-store");
  const parsed = parseRequestBody(redemptionPrepareBody, await c.req.json().catch(() => null), {
    status: 400,
    message: "attemptId and creditId are required",
  });
  const { human, workspaceId } = input;
  const target = await resolveTarget();
  const existing = await prepareCodexRedemption(deps, input, target, parsed);
  const secret = deps.settings.betterAuthSecret;
  if (!secret) {
    throw new HTTPException(503, { message: "managed browser confirmation is unavailable" });
  }
  const expiresAt = Math.floor(Date.now() / 1000) + CODEX_REDEMPTION_CONFIRMATION_SECONDS;
  const confirmationToken = await signCodexRedemptionConfirmation(secret, {
    version: 1,
    attemptId: parsed.attemptId,
    workspaceId,
    credentialId: target.credentialId,
    creditId: parsed.creditId,
    subjectId: human.subjectId,
    browserSessionHash: human.browserSessionHash,
    expiresAt,
  });
  return c.json({
    attemptId: parsed.attemptId,
    confirmationToken,
    expiresAt: new Date(expiresAt * 1000).toISOString(),
    resumable: existing?.status === "provider_started" || existing?.status === "completed",
    recoveryStatus:
      existing?.status === "provider_started" || existing?.status === "completed"
        ? existing.status
        : null,
  });
}

/**
 * Everything a redemption checks and settles before it is confirmed: the
 * person's authority over the account, one logical attempt per reset across
 * workspaces, and this caller taking over an earlier attempt of the same
 * reset so it is recovered on its one upstream key. Returns that attempt.
 */
async function prepareCodexRedemption(
  deps: ApiRouteDeps,
  input: CoreRedemptionInput,
  target: RedemptionTarget,
  parsed: { attemptId: string; creditId: string },
) {
  const { human, accountId, workspaceId } = input;
  const { credentialId, organizationManaged } = target;
  return await asRedemptionHuman(human, async () => {
    const authority = await readSubscriptionCoreCodexResetAuthority(deps.db, {
      accountId,
      workspaceId,
      credentialId,
      subjectId: human.subjectId,
    });
    if (organizationManaged && !authority?.owned) organizationManagedRedemption();
    if (!authority) throw new HTTPException(404, { message: "codex account not found" });
    let existing = await getCodexResetRedemptionAttempt(deps.db, workspaceId, parsed.attemptId);
    if (!existing && authority.owned) {
      // The same person's attempt filed in another workspace (an
      // organization account redeemed from several workspaces, or a ledger
      // row the cutover kept in its legacy workspace) is moved here so it is
      // recovered on its one upstream key; another workspace's hold on this
      // credit refuses a second logical redemption.
      const fence = await fenceSubscriptionCoreCodexResetCredit(deps.db, {
        accountId,
        workspaceId,
        credentialId,
        subjectId: human.subjectId,
        creditId: parsed.creditId,
        attemptId: parsed.attemptId,
      });
      if (fence === "held_elsewhere") {
        throw new HTTPException(409, {
          message: "this reset credit is already being redeemed from another workspace",
        });
      }
      if (fence === "refiled") {
        existing = await getCodexResetRedemptionAttempt(deps.db, workspaceId, parsed.attemptId);
      }
    }
    if (!authority.owned) {
      throw new HTTPException(403, {
        message:
          "only an organization administrator or an administrator of the workspace that manages this subscription may redeem its reset credits",
      });
    }
    if (
      existing &&
      (existing.credentialId !== credentialId ||
        existing.creditId !== parsed.creditId ||
        existing.subjectId !== human.subjectId)
    ) {
      throw new HTTPException(409, { message: "logical redemption attempt identity mismatch" });
    }
    if (existing) {
      const adoption = await adoptCodexResetRedemptionAttempt(
        deps.db,
        {
          accountId,
          workspaceId,
          attemptId: existing.id,
          credentialId,
          creditId: existing.creditId,
          subjectId: human.subjectId,
          browserSessionHash: human.browserSessionHash,
        },
        subscriptionCoreCodexResetAuthority,
      );
      if (adoption.kind === "in_progress") {
        throw new HTTPException(409, {
          message:
            "this redemption is still in progress; try again shortly with the same attemptId",
        });
      }
      if (adoption.kind === "not_found") {
        throw new HTTPException(409, { message: "redemption recovery state changed" });
      }
      if (adoption.kind === "forbidden") {
        throw new HTTPException(403, { message: "redemption owner is unavailable" });
      }
      if (adoption.kind === "conflict") {
        throw new HTTPException(409, { message: "logical redemption attempt identity mismatch" });
      }
      existing = adoption.attempt;
    }
    if (authority.status !== "active" && existing?.status !== "completed") {
      throw new HTTPException(403, { message: "redemption credential is unavailable" });
    }
    return existing;
  });
}

/**
 * Redeem one reset. The person in the browser confirms twice: the Redeem
 * dialog prepares and returns a short-lived token bound to their browser
 * session, which this request must carry with the typed confirmation.
 *
 * An agent acting as the person (a chat's app action, or a connected agent)
 * redeems in this one request: it prepares here and confirms now. Its token
 * would prove nothing more, since its stand-in session is the same for every
 * request it makes as that person; in a chat, the person's approval of this
 * exact call is the explicit decision, and it holds however long they took to
 * give it. The ledger's DB-time confirmation fence and the one upstream key
 * per attempt apply on both paths.
 */
export async function coreCodexResetRedeem(
  c: Context,
  deps: ApiRouteDeps,
  input: CoreRedemptionInput,
  resolveTarget: () => Promise<RedemptionTarget> = () => workspaceRedemptionTarget(deps, input),
) {
  c.header("cache-control", "no-store");
  const { human, accountId, workspaceId } = input;
  const body = await c.req.json().catch(() => null);
  const parsed = human.agent
    ? parseRequestBody(redemptionBody, body, {
        status: 400,
        message: "attemptId and creditId are required",
      })
    : parseRequestBody(redemptionBody.required(), body, {
        status: 400,
        message: "explicit redemption confirmation is required",
      });
  if (!human.agent && parsed.confirmation !== CODEX_REDEMPTION_CONFIRMATION) {
    throw new HTTPException(400, { message: "explicit redemption confirmation is required" });
  }
  const secret = deps.settings.betterAuthSecret;
  if (!human.agent && !secret) {
    throw new HTTPException(503, { message: "managed browser confirmation is unavailable" });
  }
  const target = await resolveTarget();
  const { credentialId } = target;
  let confirmationExpiresAt: number;
  if (human.agent) {
    await prepareCodexRedemption(deps, input, target, parsed);
    confirmationExpiresAt = Math.floor(Date.now() / 1000) + CODEX_REDEMPTION_CONFIRMATION_SECONDS;
  } else {
    const claims = await verifyCodexRedemptionConfirmation(secret!, parsed.confirmationToken!);
    if (
      !claims ||
      claims.attemptId !== parsed.attemptId ||
      claims.workspaceId !== workspaceId ||
      claims.credentialId !== credentialId ||
      claims.creditId !== parsed.creditId ||
      claims.subjectId !== human.subjectId ||
      claims.browserSessionHash !== human.browserSessionHash
    ) {
      throw new HTTPException(403, { message: "redemption confirmation is invalid or expired" });
    }
    confirmationExpiresAt = claims.expiresAt;
  }
  const db = deps.db;
  return await asRedemptionHuman(human, async () => {
    const claimHolderId = crypto.randomUUID();
    const claimed = await claimCodexResetRedemption(
      db,
      {
        id: parsed.attemptId,
        accountId,
        workspaceId,
        credentialId,
        subjectId: human.subjectId,
        browserSessionHash: human.browserSessionHash,
        creditId: parsed.creditId,
        confirmationExpiresAt: new Date(confirmationExpiresAt * 1000),
        claimHolderId,
      },
      subscriptionCoreCodexResetAuthority,
      subscriptionCoreCodexResetCreditFence,
    );
    if (claimed.kind === "not_found") {
      throw new HTTPException(404, { message: "codex account not found" });
    }
    if (claimed.kind === "forbidden") {
      if (target.organizationManaged) organizationManagedRedemption();
      throw new HTTPException(403, { message: "redemption owner or credential is unavailable" });
    }
    if (claimed.kind === "conflict") {
      throw new HTTPException(409, { message: "logical redemption attempt identity mismatch" });
    }
    if (claimed.kind === "in_progress") {
      return c.json({ status: "in_progress", attemptId: parsed.attemptId }, 409);
    }
    const finishResponse = (outcome: string) =>
      c.json({ status: "completed", attemptId: parsed.attemptId, outcome, overview: null });
    if (claimed.kind === "completed") return finishResponse(claimed.attempt.outcome!);

    const attempt = claimed.attempt;
    const ledger = { accountId, workspaceId, attemptId: attempt.id, claimHolderId };
    const provider = target.provider();
    let token: Awaited<ReturnType<typeof provider.getToken>>;
    try {
      token = await provider.getToken();
    } catch {
      if (attempt.status === "processing") {
        await abandonCodexResetRedemptionBeforeProvider(db, ledger);
        return c.json(
          { status: "preflight_unavailable", attemptId: attempt.id, retryable: true },
          503,
        );
      }
      await releaseCodexResetRedemptionClaim(db, {
        ...ledger,
        failureKind: "provider_auth_unavailable",
      });
      return c.json(
        { status: "provider_unavailable", attemptId: attempt.id, retryable: true },
        503,
      );
    }
    const auth = {
      accessToken: token.accessToken,
      chatgptAccountId: token.chatgptAccountId,
      isFedramp: token.isFedramp,
      clientVersion: CODEX_CLIENT_VERSION,
    };
    const requestFetch = provider.fetch;
    if (attempt.status === "processing") {
      const details = await fetchCodexRateLimitResetCredits(auth, requestFetch);
      if (!details.ok) {
        await abandonCodexResetRedemptionBeforeProvider(db, ledger);
        return c.json(
          { status: "preflight_unavailable", attemptId: attempt.id, retryable: true },
          503,
        );
      }
      if (!freshActionableCredit(details.details, attempt.creditId)) {
        await abandonCodexResetRedemptionBeforeProvider(db, ledger);
        return c.json({ status: "not_actionable", attemptId: attempt.id, retryable: false }, 409);
      }
    }
    const fenced = await fenceCodexResetRedemptionSend(
      db,
      {
        ...ledger,
        credentialId,
        subjectId: human.subjectId,
        browserSessionHash: human.browserSessionHash,
      },
      subscriptionCoreCodexResetAuthority,
    );
    if (fenced.kind !== "ready") {
      if (fenced.reason === "confirmation_expired") {
        return c.json(
          { status: "confirmation_expired", attemptId: attempt.id, retryable: true },
          403,
        );
      }
      if (fenced.reason === "credential_unavailable") {
        return c.json(
          { status: "provider_unavailable", attemptId: attempt.id, retryable: true },
          503,
        );
      }
      return c.json({ status: "in_progress", attemptId: attempt.id }, 409);
    }
    const sendAttempt = fenced.attempt;
    // The one upstream idempotency key of this logical attempt: an ambiguous
    // send is recovered with the same key, never reissued with a new one.
    const consumed = await consumeCodexRateLimitResetCredit(
      auth,
      { idempotencyKey: sendAttempt.upstreamIdempotencyKey, creditId: sendAttempt.creditId },
      requestFetch,
    );
    if (!consumed.ok) {
      await releaseCodexResetRedemptionClaim(db, {
        ...ledger,
        failureKind: `provider_${consumed.reason}`,
      });
      return c.json({ status: "ambiguous", attemptId: attempt.id, retryable: true }, 503);
    }
    const completion = await completeSubscriptionCoreCodexResetRedemption(db, {
      ...ledger,
      outcome: consumed.result.outcome,
    });
    if (!completion.attempt) {
      return c.json({ status: "in_progress", attemptId: attempt.id }, 409);
    }
    void deliverSubscriptionCoreCodexWake(db, completion.wake).catch(() => undefined);
    return finishResponse(completion.attempt.outcome!);
  });
}
