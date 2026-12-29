import type { GitCredentialTransport } from "@opengeni/contracts";
import { createHash } from "node:crypto";

/**
 * What happens to Git when the person's own GitHub account (Your GitHub) can't
 * be used in a turn: Git for those repositories stops with the reason, and
 * everything else in the turn keeps working. A Connected Machine
 * (connected-machine-personal-git.ts) and a managed sandbox
 * (RunGitCredentialOptions.personalGitHubUnavailable) share the reasons and
 * the routes here.
 */

/**
 * The person's identity can't be used for these repositories in this turn: not
 * granted, disconnected, or no longer covering them. A lost attempt, a
 * database failure and a malformed answer are not this: they stay ordinary
 * errors.
 */
export class PersonalGitHubUnavailableError extends Error {
  override readonly name = "PersonalGitHubUnavailableError";

  constructor(
    message: string,
    /**
     * The refused repositories, when the identity is fine for the others.
     * Absent: it can't be used for any of them.
     */
    readonly repositoryUris?: readonly string[],
  ) {
    super(message);
  }
}

/**
 * A broker route key of the valid shape that no route ever has: the broker
 * answers 401 without a pass, so Git asks the helper, which explains.
 */
const UNAVAILABLE_ROUTE_PREFIX = "opengeni-your-github-unavailable";
const ROUTE_ID_LENGTH = 43;
export const PERSONAL_GIT_UNAVAILABLE_ROUTE_ID = UNAVAILABLE_ROUTE_PREFIX.padEnd(
  ROUTE_ID_LENGTH,
  "0",
);
/**
 * Where the personal repositories go when the deployment has no https broker
 * origin: a host that never resolves, so Git fails rather than using other
 * credentials.
 */
export const PERSONAL_GIT_UNAVAILABLE_FALLBACK_ORIGIN =
  "https://your-github-is-unavailable.opengeni.invalid";

/**
 * Broker routes for repositories whose identity is unavailable: one per
 * repository, stable between turns, and none of them ever exists.
 */
export function personalGitUnavailableTransport(
  repositoryUris: readonly string[],
  brokerOrigin: string | null,
): GitCredentialTransport {
  const origin = brokerOrigin?.startsWith("https://")
    ? new URL(brokerOrigin).origin
    : PERSONAL_GIT_UNAVAILABLE_FALLBACK_ORIGIN;
  return {
    kind: "http_broker",
    repositories: [...new Set(repositoryUris)].map((repositoryUri) => {
      const suffix = createHash("sha256")
        .update(repositoryUri, "utf8")
        .digest("base64url")
        .slice(0, ROUTE_ID_LENGTH - UNAVAILABLE_ROUTE_PREFIX.length);
      return {
        repositoryUri,
        brokerUri: `${origin}/v1/git/personal/${UNAVAILABLE_ROUTE_PREFIX}${suffix}`,
      };
    }),
  };
}

/**
 * Why the person's identity is unavailable, in words for the agent and the
 * person. The connect link is shown only where connecting or choosing
 * repositories in Your GitHub can fix it.
 */
export function personalGitUnavailableMessage(error: unknown, setupUrl: string | null): string {
  const text = error instanceof Error ? error.message : "";
  const [reason, link] = classifyUnavailable(text);
  return [
    `Opengeni: this repository is used as the person through Your GitHub, which is unavailable here: ${reason}.`,
    link && setupUrl ? `The person can connect or reconnect Your GitHub at ${setupUrl}` : null,
    "Opengeni does not fall back to another GitHub identity for it.",
  ]
    .filter(Boolean)
    .join(" ");
}

function classifyUnavailable(text: string): [reason: string, link: boolean] {
  if (
    /repository authority changed|requested repositor|accepted repository|exceeds the accepted/iu.test(
      text,
    )
  ) {
    return ["this repository is no longer one this chat may use as the person", true];
  }
  // Reconnecting fixes neither of these two.
  if (/: session_authority_epoch_changed$/u.test(text)) {
    return ["who can use this chat changed after it was given the person’s access", false];
  }
  if (/: owner_membership_inactive$/u.test(text)) {
    return ["the person’s access to this workspace changed", false];
  }
  if (/connection is unavailable|connection authority is no longer current/iu.test(text)) {
    return ["the person’s GitHub connection needs to be reconnected", true];
  }
  if (/delegation is unavailable/iu.test(text)) {
    return ["this chat was not given the person’s Your GitHub access", false];
  }
  if (/credential authority is no longer current|timed out/iu.test(text)) {
    return [
      "the person’s GitHub credentials could not be prepared just now; retry the command",
      false,
    ];
  }
  if (/broker is unavailable|broker configuration is unavailable/iu.test(text)) {
    return ["Your GitHub is not available on this deployment", false];
  }
  return ["the person’s GitHub credentials could not be prepared", true];
}
