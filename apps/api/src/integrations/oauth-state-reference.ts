import { randomUUID } from "node:crypto";
import { HTTPException } from "hono/http-exception";
import type { Settings } from "@opengeni/config";
import { requireEnvironmentEncryption } from "@opengeni/core";
import {
  type Database,
  decryptEnvironmentValue,
  encryptEnvironmentValue,
  loadIntegrationOAuthPendingState,
  storeIntegrationOAuthPendingState,
} from "@opengeni/db";
import { createSignedState, readSignedState } from "@opengeni/github";

/** How long a person has to finish a provider's sign-in. */
export const oauthStateTtlMs = 10 * 60 * 1000;

export function requireIntegrationsStateSecret(settings: Settings): string {
  const secret = settings.integrationsStateSecret?.trim();
  if (!secret) {
    throw new HTTPException(503, {
      message: "integrations OAuth requires OPENGENI_INTEGRATIONS_STATE_SECRET",
    });
  }
  return secret;
}

const REFERENCE_KIND = "oauth_state_reference";
/** The connector (MCP) flow's reference before every flow shared this one. */
const MCP_REFERENCE_KIND = "mcp_oauth_reference";
/** Stripe caps `state` at 1024 characters, the strictest provider limit known. */
export const OAUTH_STATE_REFERENCE_MAX_LENGTH = 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * The `state` a provider round-trips, for an integration sign-in's full
 * signed state.
 *
 * The full state (owner, ownership, browser binding, encrypted PKCE verifier,
 * an external actor's continuation, scopes, reconnect target, ...) grows
 * with what the sign-in carries, and providers cap the authorize URL (Microsoft
 * refuses a long query string, Stripe a `state` over 1024 characters). So it
 * waits encrypted at rest for its normal lifetime, and only a short signed
 * reference to it leaves. The callback reads the full state back with
 * {@link resolveOAuthStateReference} and checks it exactly as before.
 *
 * The reference also names the connect attempt it belongs to, so a callback
 * whose state has expired still finds where to return the browser
 * (connect-callback-return.ts); like the full state, it authorizes nothing.
 */
export async function referenceOAuthState(
  db: Database,
  settings: Settings,
  input: {
    /** The flow's full signed state. */
    state: string;
    accountId: string;
    workspaceId: string;
    subjectId: string;
    connectAttemptId?: string | undefined;
  },
): Promise<string> {
  const id = randomUUID();
  const reference = createSignedState(requireIntegrationsStateSecret(settings), {
    kind: REFERENCE_KIND,
    id,
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    ...(input.connectAttemptId
      ? { subjectId: input.subjectId, connectAttemptId: input.connectAttemptId }
      : {}),
  });
  if (reference.length > OAUTH_STATE_REFERENCE_MAX_LENGTH) {
    throw new Error("OAuth state reference exceeded its provider-safe length");
  }
  await storeIntegrationOAuthPendingState(db, {
    id,
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    stateEncrypted: encryptEnvironmentValue(requireEnvironmentEncryption(settings), input.state),
    expiresAt: new Date(Date.now() + oauthStateTtlMs),
  });
  return reference;
}

/**
 * The full signed state a callback's `state` stands for. A reference is
 * read back from rest; anything else (a full state from before references,
 * or something that is no state at all) is returned unchanged, as is a
 * reference whose state is gone or expired: the flow's own state check then
 * refuses it exactly as it refuses any invalid or expired state.
 */
export async function resolveOAuthStateReference(
  db: Database,
  settings: Settings,
  raw: string | undefined,
): Promise<string | undefined> {
  const secret = settings.integrationsStateSecret?.trim();
  if (!raw || !secret) return raw;
  const reference = readSignedState(raw, secret) as Record<string, unknown> | null;
  if (reference?.kind !== REFERENCE_KIND && reference?.kind !== MCP_REFERENCE_KIND) return raw;
  const { id, accountId, workspaceId } = reference;
  if (
    typeof id !== "string" ||
    typeof accountId !== "string" ||
    typeof workspaceId !== "string" ||
    ![id, accountId, workspaceId].every((value) => UUID.test(value))
  )
    return raw;
  const encrypted = await loadIntegrationOAuthPendingState(db, { accountId, workspaceId, id });
  if (!encrypted) return raw;
  const state = decryptEnvironmentValue(requireEnvironmentEncryption(settings), encrypted);
  const full = readSignedState(state, secret);
  if (full && (full.accountId !== accountId || full.workspaceId !== workspaceId)) {
    throw new HTTPException(400, { message: "OAuth state reference mismatch" });
  }
  return state;
}
