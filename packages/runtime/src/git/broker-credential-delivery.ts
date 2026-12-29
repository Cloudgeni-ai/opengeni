import { errorMessage } from "@opengeni/contracts/values";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { isRetryableSetupFileWriteFailure } from "../sandbox-setup-soft-failure";
import { shellQuote } from "../sandbox-setup/shell-quote";
import { GIT_BROKER_SEED_ROOT } from "../sandbox/platform-credentials";
import { gitBindingSeedEnv, gitCredentialBindingHash } from "./credential-bindings";
import type {
  GitCredentialBindingSeed,
  GitCredentialTokenWriterSession,
  StagedGitCredentialBindingSeed,
} from "./credential-seeds";
import { GH_GATEWAY_KIT_SCRIPT } from "./gh-gateway";

export function gitCredentialBindingSeedExportPrefix(bindings: GitCredentialBindingSeed[]): string {
  return bindings
    .filter((binding) => binding.transport?.kind !== "http_broker")
    .map((binding) => `export ${gitBindingSeedEnv(binding)}=${shellQuote(binding.token)}`)
    .join("\n");
}

const GIT_BROKER_CREDENTIAL_DELIVERY_FAILED = "Sandbox could not receive the Git broker credential";

const GIT_BROKER_SEED_WRITE_RETRY_DELAYS_MS = [200, 1_000];

const GIT_BROKER_DELIVERY_CAUSE_MAX_CHARS = 300;

/**
 * A private Git broker credential could not be written into the box. The
 * message names the underlying failure with every broker bearer redacted, and
 * `cause` keeps the original error, so setup can tell a full disk (fails softly
 * with a notice) or an unanswered machine agent (recovered or replaced by the
 * worker) from other failures.
 */
export class GitBrokerCredentialDeliveryError extends Error {
  override readonly name = "GitBrokerCredentialDeliveryError";

  constructor(detail: string, cause: unknown) {
    super(
      detail
        ? `${GIT_BROKER_CREDENTIAL_DELIVERY_FAILED}: ${detail}`
        : GIT_BROKER_CREDENTIAL_DELIVERY_FAILED,
      { cause },
    );
  }
}

function redactGitBrokerCredentials(text: string, bindings: GitCredentialBindingSeed[]): string {
  let redacted = text;
  for (const binding of bindings) {
    for (const secret of [binding.token, ...binding.token.split("\n")]) {
      if (secret.length >= 4) redacted = redacted.split(secret).join("[redacted]");
    }
  }
  return redacted;
}

function redactGitBrokerCredentialDetail(
  error: unknown,
  bindings: GitCredentialBindingSeed[],
): string {
  const detail = redactGitBrokerCredentials(errorMessage(error), bindings)
    .replace(/\s+/g, " ")
    .trim();
  return detail.length > GIT_BROKER_DELIVERY_CAUSE_MAX_CHARS
    ? `${detail.slice(0, GIT_BROKER_DELIVERY_CAUSE_MAX_CHARS)}…`
    : detail;
}

/**
 * Redact broker bearers in place from every error in the cause graph that is
 * kept as `cause`, so serializing the chain (for example into workflow
 * history) cannot carry one. Typed fields the classifiers read are unchanged.
 */
function redactGitBrokerCredentialCauseGraph(
  error: unknown,
  bindings: GitCredentialBindingSeed[],
): void {
  const queue: unknown[] = [error];
  const seen = new Set<object>();
  for (let index = 0; index < queue.length && seen.size < 64; index += 1) {
    const node = queue[index];
    if (!node || typeof node !== "object" || seen.has(node)) continue;
    seen.add(node);
    try {
      if (node instanceof Error) {
        for (const field of ["message", "stack"] as const) {
          const value = node[field];
          if (typeof value !== "string") continue;
          const redacted = redactGitBrokerCredentials(value, bindings);
          if (redacted !== value) {
            Object.defineProperty(node, field, {
              value: redacted,
              writable: true,
              configurable: true,
            });
          }
        }
      }
      const record = node as { cause?: unknown; error?: unknown; errors?: unknown };
      queue.push(record.cause, record.error);
      if (Array.isArray(record.errors)) queue.push(...record.errors.slice(0, 16));
    } catch {
      // A frozen or unreadable node keeps its text; the wrapper's message is
      // redacted regardless.
    }
  }
}

export async function stageGitHttpBrokerBindingSeeds(
  session: GitCredentialTokenWriterSession,
  bindings: GitCredentialBindingSeed[],
  runAs?: string,
  options: { ghGatewayKit?: boolean; retryDelaysMs?: readonly number[] } = {},
): Promise<{
  editor: ReturnType<NonNullable<GitCredentialTokenWriterSession["createEditor"]>> | null;
  staged: StagedGitCredentialBindingSeed[];
  /** Staged GH_GATEWAY_KIT_SCRIPT, or null when not requested or not delivered. */
  ghGatewayKit: string | null;
}> {
  const brokered = bindings.filter(
    (binding) => binding.transport?.kind === "http_broker" && !binding.unavailable,
  );
  if (brokered.length === 0 && !options.ghGatewayKit) {
    return { editor: null, staged: [], ghGatewayKit: null };
  }
  const editor = session.createEditor?.(runAs);
  if (!editor) {
    // Only the optional kit was to be delivered.
    if (brokered.length === 0) return { editor: null, staged: [], ghGatewayKit: null };
    throw new Error("Sandbox does not support private Git broker credential delivery");
  }
  // The kit is static and optional: it is written alongside the seeds, and a
  // failed write only leaves `gh` without the gateway for this turn.
  const ghGatewayKit = options.ghGatewayKit
    ? stageGhGatewayKit(editor)
    : Promise.resolve<string | null>(null);
  const staged: StagedGitCredentialBindingSeed[] = [];
  const cleanupEligible: StagedGitCredentialBindingSeed[] = [];
  const retryDelaysMs = options.retryDelaysMs ?? GIT_BROKER_SEED_WRITE_RETRY_DELAYS_MS;
  try {
    for (const binding of brokered) {
      const bindingHash = gitCredentialBindingHash(binding.credentialBindingId);
      const diff = binding.token
        .split("\n")
        .map((line) => `+${line}`)
        .join("\n");
      for (let attempt = 0; ; attempt += 1) {
        // A fresh random path per attempt: a routed editor write can take
        // effect remotely and still reject if its response is lost. Register
        // the path for best-effort cleanup before awaiting, but expose it to
        // the token command only after success.
        const candidate = { bindingHash, path: `${GIT_BROKER_SEED_ROOT}/${randomUUID()}` };
        cleanupEligible.push(candidate);
        try {
          await editor.createFile({ type: "create_file", path: candidate.path, diff });
          staged.push(candidate);
          break;
        } catch (error) {
          const delayMs = retryDelaysMs[attempt];
          if (delayMs === undefined || !isRetryableSetupFileWriteFailure(error)) throw error;
          console.warn(
            `[opengeni] Git broker credential write failed (attempt ${attempt + 1}); retrying: ${redactGitBrokerCredentialDetail(error, brokered)}`,
          );
          await delay(delayMs);
          // The abandoned attempt may still have landed: remove it now (after
          // the delay, so a late write has landed), since a later successful
          // attempt hands only its own path onward. A failed delete keeps the
          // path for the final cleanup on failure.
          try {
            await editor.deleteFile({ type: "delete_file", path: candidate.path });
            cleanupEligible.splice(cleanupEligible.indexOf(candidate), 1);
          } catch {
            // Best effort, as in cleanupStagedGitCredentialSeeds.
          }
        }
      }
    }
    return { editor, staged, ghGatewayKit: await ghGatewayKit };
  } catch (error) {
    const kit = await ghGatewayKit;
    await cleanupStagedGitCredentialSeeds(editor, cleanupEligible, kit);
    redactGitBrokerCredentialCauseGraph(error, brokered);
    const detail = redactGitBrokerCredentialDetail(error, brokered);
    console.warn(`[opengeni] ${GIT_BROKER_CREDENTIAL_DELIVERY_FAILED}: ${detail}`);
    throw new GitBrokerCredentialDeliveryError(detail, error);
  }
}

async function stageGhGatewayKit(
  editor: NonNullable<ReturnType<NonNullable<GitCredentialTokenWriterSession["createEditor"]>>>,
): Promise<string | null> {
  const path = `${GIT_BROKER_SEED_ROOT}/${randomUUID()}`;
  const diff = GH_GATEWAY_KIT_SCRIPT.split("\n")
    .map((line) => `+${line}`)
    .join("\n");
  try {
    await editor.createFile({ type: "create_file", path, diff });
    return path;
  } catch (error) {
    console.warn("[sandbox] gh gateway kit was not delivered", {
      error: error instanceof Error ? error.message : String(error),
    });
    try {
      await editor.deleteFile({ type: "delete_file", path });
    } catch {
      // Best effort: the random path holds no credential.
    }
    return null;
  }
}

export async function cleanupStagedGitCredentialSeeds(
  editor: NonNullable<ReturnType<NonNullable<GitCredentialTokenWriterSession["createEditor"]>>>,
  staged: StagedGitCredentialBindingSeed[],
  ghGatewayKit: string | null = null,
): Promise<void> {
  await Promise.all(
    [...staged.map(({ path }) => path), ...(ghGatewayKit ? [ghGatewayKit] : [])].map(
      async (path) => {
        try {
          await editor.deleteFile({ type: "delete_file", path });
        } catch {
          // Cleanup is best effort. The staged path is random and the broker
          // bearer expires within five minutes. The path is in the workspace,
          // so archives would save a leftover: the next setup removes staged
          // files older than ten minutes (staleGitBrokerSeedSweepLines).
        }
      },
    ),
  );
}
