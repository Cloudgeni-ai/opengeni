import { gitRemoteUriAliases } from "@opengeni/contracts";
import { mergeGitConfigEnvironment } from "@opengeni/runtime/sandbox";
import type { GitCredentialBindingSeed } from "../environment";

/**
 * The person's own GitHub account (Your GitHub) for Git on a Connected Machine.
 *
 * A managed sandbox gets the person's Git broker routes and pass as private
 * files. A Connected Machine is shared and owned by someone else, so nothing
 * is written to it: each command this chat runs there carries, in its own
 * process environment only,
 *
 * - the short-lived, exact-attempt broker pass (`OPENGENI_PERSONAL_GIT_PASS_<n>`),
 * - Git config (`GIT_CONFIG_COUNT` entries) that sends the chat's personal
 *   repositories (`https://github.com/<owner>/<repo>` and its `.git` spelling)
 *   to their broker routes, and a credential helper for those routes that
 *   reads the pass from the environment. An empty helper first clears the
 *   machine's own helpers for the broker origin, so the pass is never stored.
 *
 * Other repositories keep the machine's own Git credentials. When the person's
 * identity can't be used, the same repositories are sent to an unavailable
 * broker route whose helper prints why and how to reconnect, so Git fails with
 * an actionable message instead of falling back to the machine's identity.
 */

export const PERSONAL_GIT_PASS_ENV_PREFIX = "OPENGENI_PERSONAL_GIT_PASS_";

/** The broker reads the pass from the Basic password; the name is cosmetic. */
const BROKER_USERNAME = "x-access-token";
/**
 * A broker route key of the valid shape that no route ever has: the broker
 * answers 401 without a pass, so Git asks the helper, which explains.
 */
export const PERSONAL_GIT_UNAVAILABLE_ROUTE_ID = "opengeni-your-github-unavailable".padEnd(43, "0");
/**
 * Git's `insteadOf` matches prefixes, so `https://github.com/acme/web` would
 * also rewrite `https://github.com/acme/web-ops`. Longer identity rules for
 * every character a GitHub repository name can continue with keep sibling
 * repositories on the machine's own credentials. (The broker would refuse a
 * sibling anyway: its route keys have a fixed length.)
 */
const REPOSITORY_NAME_CONTINUATIONS = [
  ..."ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._-",
];
/** Above this many remote spellings the sibling rules are left out to keep each command small. */
const MAX_GUARDED_REMOTE_SPELLINGS = 16;
/** Re-mint when less than this remains on the pass (its lifetime is 5 minutes). */
const PASS_REFRESH_LEAD_MS = 3 * 60_000;
const EMPTY_RECHECK_MS = 60_000;
const FAILURE_RECHECK_MS = 30_000;
const DEFAULT_PREPARE_TIMEOUT_MS = 15_000;

type GitConfigEntry = readonly [key: string, value: string];

function hasControlCharacter(value: string): boolean {
  return /[\u0000-\u001f\u007f]/u.test(value);
}

function gitConfigEnvironment(
  entries: readonly GitConfigEntry[],
  extra: Record<string, string> = {},
): Record<string, string> {
  if (entries.length === 0) return {};
  const environment: Record<string, string> = {
    ...extra,
    GIT_CONFIG_COUNT: String(entries.length),
  };
  entries.forEach(([key, value], index) => {
    environment[`GIT_CONFIG_KEY_${index}`] = key;
    environment[`GIT_CONFIG_VALUE_${index}`] = value;
  });
  return environment;
}

/** `url.<target>.insteadOf` for every spelling of each repository, plus sibling identity rules. */
function rewriteEntries(
  routes: ReadonlyArray<{ repositoryUri: string; target: string }>,
): GitConfigEntry[] {
  const rewrites = new Map<string, string>();
  for (const route of routes) {
    for (const alias of gitRemoteUriAliases(route.repositoryUri, "github")) {
      if (!rewrites.has(alias)) rewrites.set(alias, route.target);
    }
  }
  const entries: GitConfigEntry[] = [...rewrites].map(
    ([alias, target]) => [`url.${target}.insteadOf`, alias] as const,
  );
  if (rewrites.size <= MAX_GUARDED_REMOTE_SPELLINGS) {
    for (const alias of rewrites.keys()) {
      for (const next of REPOSITORY_NAME_CONTINUATIONS) {
        const sibling = `${alias}${next}`;
        if (!rewrites.has(sibling)) entries.push([`url.${sibling}.insteadOf`, sibling]);
      }
    }
  }
  return entries;
}

function passHelper(index: number): string {
  const variable = `${PERSONAL_GIT_PASS_ENV_PREFIX}${index}`;
  return `!f() { [ "$1" = get ] || return 0; [ -n "\${${variable}:-}" ] || return 0; printf 'username=%s\\npassword=%s\\n' ${BROKER_USERNAME} "\$${variable}"; }; f`;
}

/**
 * Per-command environment for the person's broker bindings. Bindings without
 * a broker transport (none today) are left out.
 */
export function personalGitBrokerExecEnvironment(
  bindings: readonly GitCredentialBindingSeed[],
): Record<string, string> {
  const passes: Record<string, string> = {};
  const helperEntries: GitConfigEntry[] = [];
  const origins = new Set<string>();
  const routes: Array<{ repositoryUri: string; target: string }> = [];
  let index = 0;
  for (const binding of bindings) {
    if (binding.transport?.kind !== "http_broker" || !binding.token) continue;
    if (hasControlCharacter(binding.token)) continue;
    const bindingRoutes = binding.transport.repositories.filter(
      (route) => !hasControlCharacter(route.brokerUri) && !hasControlCharacter(route.repositoryUri),
    );
    if (bindingRoutes.length === 0) continue;
    passes[`${PERSONAL_GIT_PASS_ENV_PREFIX}${index}`] = binding.token;
    for (const route of bindingRoutes) {
      origins.add(new URL(route.brokerUri).origin);
      helperEntries.push([`credential.${route.brokerUri}.helper`, passHelper(index)]);
      routes.push({ repositoryUri: route.repositoryUri, target: route.brokerUri });
    }
    index += 1;
  }
  if (routes.length === 0) return {};
  return gitConfigEnvironment(
    [
      ...[...origins].map((origin) => [`credential.${origin}.helper`, ""] as const),
      ...helperEntries,
      ...rewriteEntries(routes),
    ],
    passes,
  );
}

/**
 * Per-command environment when the person's identity can't be used: Git for
 * the personal repositories fails with `message` rather than using the
 * machine's own credentials.
 */
export function personalGitUnavailableExecEnvironment(input: {
  repositoryUris: readonly string[];
  brokerOrigin: string;
  message: string;
}): Record<string, string> {
  const repositoryUris = input.repositoryUris.filter((uri) => !hasControlCharacter(uri));
  if (repositoryUris.length === 0) return {};
  const origin = new URL(input.brokerOrigin).origin;
  const target = `${origin}/v1/git/personal/${PERSONAL_GIT_UNAVAILABLE_ROUTE_ID}`;
  // A single-quoted shell word: no quote or control character survives.
  const message = input.message.replace(/'/gu, "’").replace(/[\u0000-\u001f\u007f]/gu, " ");
  return gitConfigEnvironment([
    [`credential.${origin}.helper`, ""],
    [
      `credential.${target}.helper`,
      `!f() { [ "$1" = get ] || return 0; printf '%s\\n' '${message}' >&2; printf 'quit=1\\n'; }; f`,
    ],
    ...rewriteEntries(repositoryUris.map((repositoryUri) => ({ repositoryUri, target }))),
  ]);
}

/** Why the person's identity is unavailable, in words for the agent and the person. */
export function personalGitUnavailableMessage(error: unknown, setupUrl: string | null): string {
  const text = error instanceof Error ? error.message : "";
  const reason = /repository authority changed|requested repositor/iu.test(text)
    ? "this repository is no longer one this chat may use as the person"
    : /connection is unavailable|connection authority is no longer current/iu.test(text)
      ? "the person’s GitHub connection needs to be reconnected"
      : /broker is unavailable|broker configuration is unavailable/iu.test(text)
        ? "Your GitHub is not available on this deployment"
        : "the person’s GitHub credentials could not be prepared";
  return [
    `Opengeni: this repository is used as the person through Your GitHub, which is unavailable here: ${reason}.`,
    setupUrl ? `The person can connect or reconnect Your GitHub at ${setupUrl}` : null,
    "Opengeni does not fall back to another GitHub identity for it.",
  ]
    .filter(Boolean)
    .join(" ");
}

export type PersonalGitExecEnvironmentDeps = {
  /** The person's broker bindings for this chat's repositories; throws when unavailable. */
  mint: () => Promise<GitCredentialBindingSeed[]>;
  /** The chat's personal repositories, for the unavailable path. */
  repositoryUris: () => Promise<string[]>;
  /** Origin of the personal Git broker; null leaves the unavailable path out. */
  brokerOrigin: string | null;
  /** Console link where the person connects Your GitHub. */
  setupUrl: string | null;
  onError?: (error: unknown) => void;
  now?: () => number;
  timeoutMs?: number;
};

/**
 * The per-command provider. It mints lazily on the first command that needs
 * it, shares one mint between concurrent commands, keeps the pass in worker
 * memory only, and re-mints before it expires. It never throws: a failure
 * yields the unavailable environment (or none).
 */
export function createPersonalGitExecEnvironment(
  deps: PersonalGitExecEnvironmentDeps,
): () => Promise<Readonly<Record<string, string>>> {
  const now = deps.now ?? Date.now;
  const timeoutMs = deps.timeoutMs ?? DEFAULT_PREPARE_TIMEOUT_MS;
  let cached: { environment: Readonly<Record<string, string>>; freshUntil: number } | null = null;
  let inflight: Promise<Readonly<Record<string, string>>> | null = null;

  const unavailable = async (error: unknown): Promise<Readonly<Record<string, string>>> => {
    deps.onError?.(error);
    if (!deps.brokerOrigin) return {};
    try {
      return personalGitUnavailableExecEnvironment({
        repositoryUris: await deps.repositoryUris(),
        brokerOrigin: deps.brokerOrigin,
        message: personalGitUnavailableMessage(error, deps.setupUrl),
      });
    } catch {
      return {};
    }
  };

  const prepare = async (): Promise<Readonly<Record<string, string>>> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const bindings = await Promise.race([
        deps.mint(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error("personal GitHub Git credentials timed out")),
            timeoutMs,
          );
        }),
      ]);
      const environment = personalGitBrokerExecEnvironment(bindings);
      const expiries = bindings
        .map((binding) => (binding.expiresAt ? Date.parse(binding.expiresAt) : Number.NaN))
        .filter(Number.isFinite);
      const freshUntil =
        Object.keys(environment).length === 0
          ? now() + EMPTY_RECHECK_MS
          : expiries.length > 0
            ? Math.min(...expiries) - PASS_REFRESH_LEAD_MS
            : now() + EMPTY_RECHECK_MS;
      cached = { environment, freshUntil };
      return environment;
    } catch (error) {
      const environment = await unavailable(error);
      cached = { environment, freshUntil: now() + FAILURE_RECHECK_MS };
      return environment;
    } finally {
      if (timer) clearTimeout(timer);
    }
  };

  return async () => {
    if (cached && cached.freshUntil > now()) return cached.environment;
    inflight ??= prepare().finally(() => {
      inflight = null;
    });
    return await inflight;
  };
}

/** One provider from several; later providers' variables win, Git config entries add up. */
export function composeTransientExecEnvironments(
  ...providers: Array<
    (() => Readonly<Record<string, string>> | Promise<Readonly<Record<string, string>>>) | undefined
  >
): (() => Promise<Readonly<Record<string, string>>>) | undefined {
  const present = providers.filter((provider) => provider !== undefined);
  if (present.length === 0) return undefined;
  return async () => {
    const layers = await Promise.all(
      present.map(async (provider) => {
        try {
          return await provider();
        } catch {
          return {};
        }
      }),
    );
    return layers.reduce<Record<string, string>>(
      (merged, layer) => mergeGitConfigEnvironment(merged, layer),
      {},
    );
  };
}
