import { canonicalPublicOrigin, type Settings } from "@opengeni/config";
import { gitRemoteUriAliases, type ResourceRef } from "@opengeni/contracts";
import { personalGitHubSetupPath } from "@opengeni/contracts/personal-github";
import {
  githubGatewayRequestEnvironment,
  mergeGitConfigEnvironment,
} from "@opengeni/runtime/sandbox";
import { personalGitHubRepositoryUris, type GitCredentialBindingSeed } from "./run-git-credentials";

/**
 * The person's own GitHub account (Your GitHub) for Git on a Connected Machine.
 *
 * A managed sandbox gets the person's Git broker routes and pass as private
 * files. A Connected Machine is shared and owned by someone else, so nothing
 * is written to it: each command this chat runs there carries, in its own
 * process environment only,
 *
 * - the short-lived, exact-attempt broker pass (`OPENGENI_PERSONAL_GIT_PASS_<n>`),
 * - the person's commit identity (`OPENGENI_PERSONAL_GIT_NAME`,
 *   `OPENGENI_PERSONAL_GIT_EMAIL`), which the agent passes with `git -c` on
 *   the commands that make commits; it is not Git config for every command,
 *   which would also apply to the machine's other repositories, nor written to
 *   a clone's config, which other worktrees of a shared clone read,
 * - Git config that sends the chat's personal repositories
 *   (`https://github.com/<owner>/<repo>` and its `.git` spelling) to their
 *   broker routes for fetch and push (`insteadOf` and `pushInsteadOf`, so a
 *   machine-wide push rewrite to SSH does not win), and a credential helper
 *   for those routes that reads the pass from the environment. An empty helper
 *   first clears the machine's own helpers for the broker origin, so the pass
 *   is never stored. These rules ride `GIT_CONFIG_PARAMETERS` (Git's own `-c`
 *   channel, in the form every Git version reads); the many sibling rules
 *   ride `GIT_CONFIG_COUNT` entries (Git 2.31+), each its own variable, so no
 *   single variable grows past the kernel's limit.
 *
 * Other repositories keep the machine's own Git credentials. When the person's
 * identity can't be used, the same repositories are sent to an unavailable
 * broker route whose helper prints why and how to reconnect, so Git fails with
 * an actionable message instead of falling back to the machine's identity.
 * `insteadOf` also applies to a clone's explicit https `remote.<name>.pushurl`,
 * so such a push goes through the broker too; SSH remotes are not rewritten.
 * A machine rule for exactly a repository's URL wins the tie with ours (Git
 * keeps the first equally long match, and command config is read last).
 *
 * gh: every environment the provider returns also asks the machine's agent,
 * when it advertises `github_gateway_proxy`, to run a GitHub gateway proxy
 * private to the command (`OPENGENI_GITHUB_GATEWAY_REQUEST`, which the session
 * takes out before sending the command). With exactly one pass, gh reaches
 * GitHub through the Opengeni personal gateway with it; otherwise gh fails
 * with the reason instead of using the machine's own login. Git that gh runs
 * follows the rules above.
 */

export const PERSONAL_GIT_PASS_ENV_PREFIX = "OPENGENI_PERSONAL_GIT_PASS_";
export const PERSONAL_GIT_NAME_ENV = "OPENGENI_PERSONAL_GIT_NAME";
export const PERSONAL_GIT_EMAIL_ENV = "OPENGENI_PERSONAL_GIT_EMAIL";

/** The broker reads the pass from the Basic password; the name is cosmetic. */
const BROKER_USERNAME = "x-access-token";
/**
 * A broker route key of the valid shape that no route ever has: the broker
 * answers 401 without a pass, so Git asks the helper, which explains.
 */
export const PERSONAL_GIT_UNAVAILABLE_ROUTE_ID = "opengeni-your-github-unavailable".padEnd(43, "0");
/**
 * Where the personal repositories go when the deployment has no broker origin:
 * a host that never resolves, so Git fails rather than using the machine's
 * own credentials.
 */
const UNAVAILABLE_FALLBACK_ORIGIN = "https://your-github-is-unavailable.opengeni.invalid";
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
/**
 * Above this many remote spellings (8 repositories) the sibling rules are left
 * out to keep each command's environment small (about 27 KB per repository
 * with them); a sibling repository then fails instead of using the machine's
 * credentials.
 */
const MAX_GUARDED_REMOTE_SPELLINGS = 16;
/** Re-mint when less than this remains on the pass (its lifetime is 5 minutes). */
const PASS_REFRESH_LEAD_MS = 3 * 60_000;
/**
 * Until this much is left, a command keeps the current pass while the next one
 * is minted in the background; after it, the command waits for the new pass,
 * so every command starts with at least this long on its pass.
 */
const PASS_MIN_REMAINING_MS = 2 * 60_000;
const EMPTY_RECHECK_MS = 60_000;
const FAILURE_RECHECK_MS = 10_000;
/** A failed mint at least this slow is rechecked in the background, so an outage never holds every command. */
const SLOW_FAILURE_MS = 2_000;
const DEFAULT_PREPARE_TIMEOUT_MS = 15_000;
/**
 * Linux refuses to start a program with any one environment string over
 * 128 KiB; past this budget the essential rules ride `GIT_CONFIG_COUNT`
 * entries (one variable each) instead, which Git before 2.31 ignores.
 */
const MAX_GIT_CONFIG_PARAMETERS_BYTES = 64 * 1024;
const PASS_REFUSED_MESSAGE =
  "Opengeni: the Your GitHub credentials this command started with were refused. They last a few minutes from the start of a command, so run the git command again on its own.";
const MULTIPLE_PASSES_MESSAGE =
  "Opengeni: this chat uses more than one Your GitHub account, so gh can't act as one of them. Opengeni does not fall back to another GitHub identity for it.";

type GitConfigEntry = readonly [key: string, value: string];

function hasControlCharacter(value: string): boolean {
  return /[\u0000-\u001f\u007f]/u.test(value);
}

/** One `'key=value'` word of `GIT_CONFIG_PARAMETERS`, in the form every Git version reads. */
function gitConfigParameter([key, value]: GitConfigEntry): string {
  return `'${`${key}=${value}`.replace(/'/gu, "'\\''")}'`;
}

/**
 * `essential` rules in `GIT_CONFIG_PARAMETERS`, in order, while they fit its
 * budget; `guards` (and essentials that don't fit) as `GIT_CONFIG_COUNT`
 * entries, which Git before 2.31 ignores.
 */
function gitConfigEnvironment(
  essential: readonly GitConfigEntry[],
  guards: readonly GitConfigEntry[],
  extra: Record<string, string> = {},
): Record<string, string> {
  if (essential.length === 0) return {};
  const parameters = essential.map(gitConfigParameter).join(" ");
  const fits = Buffer.byteLength(parameters) <= MAX_GIT_CONFIG_PARAMETERS_BYTES;
  const environment: Record<string, string> = {
    ...extra,
    ...(fits ? { GIT_CONFIG_PARAMETERS: parameters } : {}),
  };
  const counted = fits ? guards : [...essential, ...guards];
  if (counted.length === 0) return environment;
  environment.GIT_CONFIG_COUNT = String(counted.length);
  counted.forEach(([key, value], index) => {
    environment[`GIT_CONFIG_KEY_${index}`] = key;
    environment[`GIT_CONFIG_VALUE_${index}`] = value;
  });
  return environment;
}

/**
 * `url.<target>.insteadOf` and `url.<target>.pushInsteadOf` for every spelling
 * of each repository, plus sibling identity rules for both. Git prefers the
 * longest match, so these win over a machine-wide rule such as
 * `url.git@github.com:.pushInsteadOf https://github.com/`.
 *
 * The sibling rules also win over a machine-wide `insteadOf` for
 * `https://github.com/`, so on such a machine a sibling repository is fetched
 * over plain https instead of the machine's own rewrite. Git config has no
 * exact-match rewrite; this keeps siblings working on ordinary machines.
 */
function rewriteEntries(routes: ReadonlyArray<{ repositoryUri: string; target: string }>): {
  rewrites: GitConfigEntry[];
  guards: GitConfigEntry[];
} {
  const rewrites = new Map<string, string>();
  for (const route of routes) {
    for (const alias of gitRemoteUriAliases(route.repositoryUri, "github")) {
      if (!rewrites.has(alias)) rewrites.set(alias, route.target);
    }
  }
  const entries: GitConfigEntry[] = [...rewrites].flatMap(([alias, target]) => [
    [`url.${target}.insteadOf`, alias] as const,
    [`url.${target}.pushInsteadOf`, alias] as const,
  ]);
  const guards: GitConfigEntry[] = [];
  if (rewrites.size <= MAX_GUARDED_REMOTE_SPELLINGS) {
    for (const alias of rewrites.keys()) {
      for (const next of REPOSITORY_NAME_CONTINUATIONS) {
        const sibling = `${alias}${next}`;
        if (rewrites.has(sibling)) continue;
        guards.push(
          [`url.${sibling}.insteadOf`, sibling],
          [`url.${sibling}.pushInsteadOf`, sibling],
        );
      }
    }
  }
  return { rewrites: entries, guards };
}

/** A single-quoted shell word for a fixed message: no quote or control character survives. */
function shellMessage(message: string): string {
  return `'${message.replace(/'/gu, "’").replace(/[\u0000-\u001f\u007f]/gu, " ")}'`;
}

/**
 * Answers `get` with the pass from the environment. When the broker refuses it
 * (Git then sends `erase`; typically a pass that expired during a long
 * command), it says what to do, without comparing the machine's clock.
 */
function passHelper(index: number): string {
  const pass = `${PERSONAL_GIT_PASS_ENV_PREFIX}${index}`;
  return `!f() { if [ "$1" = erase ]; then printf '%s\\n' ${shellMessage(PASS_REFUSED_MESSAGE)} >&2; return 0; fi; [ "$1" = get ] || return 0; [ -n "\${${pass}:-}" ] || return 0; printf 'username=%s\\npassword=%s\\n' ${BROKER_USERNAME} "\$${pass}"; }; f`;
}

/**
 * Per-command environment for the person's broker bindings. Bindings without
 * a broker transport (none today) are left out. `brokerOrigin`, when given,
 * replaces the routes' origin: the worker mints them as a managed sandbox
 * reaches the broker, which in a local Docker setup is not an address the
 * machine can reach.
 *
 * `denied` repositories that no binding covers (a repository detached
 * during the turn, or every one when the identity is unavailable) go to the
 * unavailable route, whose helper prints `message` and stops Git, so they
 * never fall through to the machine's own credentials.
 */
export function personalGitBrokerExecEnvironment(
  bindings: readonly GitCredentialBindingSeed[],
  brokerOrigin: string | null = null,
  denied?: { repositoryUris: readonly string[]; message: string },
): Record<string, string> {
  const passes: Record<string, string> = {};
  const helperEntries: GitConfigEntry[] = [];
  const origins = new Set<string>();
  const routes: Array<{ repositoryUri: string; target: string }> = [];
  let identity: { name: string; email: string } | null = null;
  let index = 0;
  for (const binding of bindings) {
    if (binding.transport?.kind !== "http_broker" || !binding.token) continue;
    if (hasControlCharacter(binding.token)) continue;
    const bindingRoutes = binding.transport.repositories
      .map((route) => ({ ...route, brokerUri: withOrigin(route.brokerUri, brokerOrigin) }))
      .filter(
        (route) =>
          route.brokerUri !== null &&
          !hasControlCharacter(route.brokerUri) &&
          !hasControlCharacter(route.repositoryUri),
      ) as Array<{ repositoryUri: string; brokerUri: string }>;
    if (bindingRoutes.length === 0) continue;
    passes[`${PERSONAL_GIT_PASS_ENV_PREFIX}${index}`] = binding.token;
    if (
      !identity &&
      binding.identity?.name.trim() &&
      binding.identity.email.trim() &&
      !hasControlCharacter(binding.identity.name) &&
      !hasControlCharacter(binding.identity.email)
    ) {
      identity = { name: binding.identity.name.trim(), email: binding.identity.email.trim() };
    }
    for (const route of bindingRoutes) {
      origins.add(new URL(route.brokerUri).origin);
      helperEntries.push([`credential.${route.brokerUri}.helper`, passHelper(index)]);
      routes.push({ repositoryUri: route.repositoryUri, target: route.brokerUri });
    }
    index += 1;
  }
  const covered = new Set(
    routes.flatMap((route) => gitRemoteUriAliases(route.repositoryUri, "github")),
  );
  const deniedUris = (denied?.repositoryUris ?? []).filter(
    (uri) =>
      !hasControlCharacter(uri) &&
      !gitRemoteUriAliases(uri, "github").some((alias) => covered.has(alias)),
  );
  if (deniedUris.length > 0 && denied) {
    const origin = new URL(brokerOrigin ?? routes[0]?.target ?? UNAVAILABLE_FALLBACK_ORIGIN).origin;
    const target = `${origin}/v1/git/personal/${PERSONAL_GIT_UNAVAILABLE_ROUTE_ID}`;
    origins.add(origin);
    helperEntries.push([
      `credential.${target}.helper`,
      `!f() { [ "$1" = get ] || return 0; printf '%s\\n' ${shellMessage(denied.message)} >&2; printf 'quit=1\\n'; }; f`,
    ]);
    for (const repositoryUri of deniedUris) routes.push({ repositoryUri, target });
  }
  if (routes.length === 0) return {};
  const { rewrites, guards } = rewriteEntries(routes);
  return gitConfigEnvironment(
    [
      ...[...origins].map((origin) => [`credential.${origin}.helper`, ""] as const),
      ...helperEntries,
      ...rewrites,
    ],
    guards,
    {
      ...passes,
      ...(identity
        ? { [PERSONAL_GIT_NAME_ENV]: identity.name, [PERSONAL_GIT_EMAIL_ENV]: identity.email }
        : {}),
    },
  );
}

function withOrigin(uri: string, origin: string | null): string | null {
  try {
    const url = new URL(uri);
    if (!origin) return url.toString();
    const replaced = new URL(origin);
    replaced.pathname = url.pathname;
    return replaced.toString();
  } catch {
    return null;
  }
}

/**
 * Per-command environment when the person's identity can't be used: Git for
 * the personal repositories fails with `message` rather than using the
 * machine's own credentials.
 */
export function personalGitUnavailableExecEnvironment(input: {
  repositoryUris: readonly string[];
  /** Null when the deployment has no broker: Git then fails on an unresolvable host. */
  brokerOrigin: string | null;
  message: string;
}): Record<string, string> {
  return personalGitBrokerExecEnvironment([], input.brokerOrigin, {
    repositoryUris: input.repositoryUris,
    message: input.message,
  });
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

export type PersonalGitExecEnvironmentDeps = {
  /** The person's broker bindings for this chat's repositories; throws when unavailable. */
  mint: () => Promise<GitCredentialBindingSeed[]>;
  /**
   * The personal repositories the turn accepted. Each is always routed: to its
   * broker route when minted, else to the unavailable route (never the
   * machine's own credentials). A fixed list, so a failure path does no I/O.
   */
  repositoryUris: readonly string[];
  /** Origin of the personal Git broker; null when the deployment has none. */
  brokerOrigin: string | null;
  /** Console link where the person connects Your GitHub. */
  setupUrl: string | null;
  onError?: (error: unknown) => void;
  /**
   * Also ask the machine's agent to run gh through the person's GitHub
   * gateway (see withPersonalGitHubGateway). The session sends that request
   * only to an agent that supports it.
   */
  githubGateway?: boolean;
  /**
   * The gh proxy's own pass for a command pass (see
   * sealPersonalGitHubGatewayProxyPass), sent with the gh request, never in
   * the command's environment; only it is renewed while a command runs.
   * Absent or null: the proxy uses the command's pass, which isn't renewed.
   */
  gatewayProxyPass?: (pass: string) => string | null;
  now?: () => number;
  timeoutMs?: number;
};

/**
 * The per-command provider. It mints lazily on the first command that needs
 * it, shares one mint between concurrent commands, keeps the pass in worker
 * memory only, and re-mints before it expires: in the background while the
 * current pass still has more than a minute left, so commands don't wait on
 * it. It never throws: a failure yields the unavailable environment, which is
 * kept (and rechecked in the background) until a mint succeeds.
 */
export function createPersonalGitExecEnvironment(
  deps: PersonalGitExecEnvironmentDeps,
): () => Promise<Readonly<Record<string, string>>> {
  const now = deps.now ?? Date.now;
  const timeoutMs = deps.timeoutMs ?? DEFAULT_PREPARE_TIMEOUT_MS;
  let cached: {
    environment: Readonly<Record<string, string>>;
    /** Until then, served as is. */
    freshUntil: number;
    /** Until then, served while a background mint runs; after it, commands wait. */
    usableUntil: number;
  } | null = null;
  let inflight: Promise<Readonly<Record<string, string>>> | null = null;
  // A mint that outlived its timeout is joined, not repeated, so a stalled
  // database or broker never piles up mints.
  let minting: ReturnType<PersonalGitExecEnvironmentDeps["mint"]> | null = null;

  const unavailable = (error: unknown): Readonly<Record<string, string>> => {
    deps.onError?.(error);
    const message = personalGitUnavailableMessage(error, deps.setupUrl);
    const gateway = (environment: Readonly<Record<string, string>>) =>
      deps.githubGateway ? withPersonalGitHubGateway(environment, null, message) : environment;
    try {
      return gateway(
        personalGitUnavailableExecEnvironment({
          repositoryUris: deps.repositoryUris,
          brokerOrigin: deps.brokerOrigin,
          message,
        }),
      );
    } catch {
      return gateway({});
    }
  };

  const prepare = async (): Promise<Readonly<Record<string, string>>> => {
    // Without an origin the machine can reach, the minted routes (a local
    // sandbox's Docker or loopback address) must not reach it either.
    if (!deps.brokerOrigin) {
      const environment = unavailable(new Error("personal GitHub Git broker is unavailable"));
      cached = {
        environment,
        freshUntil: Number.POSITIVE_INFINITY,
        usableUntil: Number.POSITIVE_INFINITY,
      };
      return environment;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const startedAt = now();
    try {
      const mint = (minting ??= deps.mint().finally(() => {
        minting = null;
      }));
      const bindings = await Promise.race([
        mint,
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error("personal GitHub Git credentials timed out")),
            timeoutMs,
          );
        }),
      ]);
      // A repository detached during the turn is no longer minted; it stops
      // with the reason instead of reaching GitHub as the machine.
      const authorityChanged = personalGitUnavailableMessage(
        new Error("personal GitHub repository authority changed"),
        deps.setupUrl,
      );
      const environment = personalGitBrokerExecEnvironment(bindings, deps.brokerOrigin, {
        repositoryUris: deps.repositoryUris,
        message: authorityChanged,
      });
      const expiries = bindings
        .map((binding) => (binding.expiresAt ? Date.parse(binding.expiresAt) : Number.NaN))
        .filter(Number.isFinite);
      const freshUntil =
        Object.keys(environment).length === 0
          ? now() + EMPTY_RECHECK_MS
          : expiries.length > 0
            ? Math.min(...expiries) - PASS_REFRESH_LEAD_MS
            : now() + EMPTY_RECHECK_MS;
      const usableUntil =
        Object.keys(environment).length > 0 && expiries.length > 0
          ? Math.min(...expiries) - PASS_MIN_REMAINING_MS
          : Number.POSITIVE_INFINITY;
      const served = deps.githubGateway
        ? withPersonalGitHubGateway(
            environment,
            deps.brokerOrigin,
            authorityChanged,
            deps.gatewayProxyPass,
          )
        : environment;
      cached = { environment: served, freshUntil, usableUntil };
      return served;
    } catch (error) {
      // A failed refresh keeps a pass that still has time left; the next
      // command after the recheck window waits for a fresh mint.
      const previous = cached;
      if (previous && previous.usableUntil > now() && hasPass(previous.environment)) {
        deps.onError?.(error);
        cached = {
          ...previous,
          freshUntil: Math.min(previous.usableUntil, now() + FAILURE_RECHECK_MS),
        };
        return previous.environment;
      }
      const environment = unavailable(error);
      const recheckAt = now() + FAILURE_RECHECK_MS;
      // A quick failure (not connected, no access) is cheap to recheck, so
      // the first command after the window waits for it and a retry after
      // the fix works. A slow one (timeout, stalled broker) is rechecked in
      // the background instead, so it never makes every command wait.
      const slow = now() - startedAt >= SLOW_FAILURE_MS;
      cached = {
        environment,
        freshUntil: recheckAt,
        usableUntil: slow ? Number.POSITIVE_INFINITY : recheckAt,
      };
      return environment;
    } finally {
      if (timer) clearTimeout(timer);
    }
  };

  const refresh = (): Promise<Readonly<Record<string, string>>> =>
    (inflight ??= prepare().finally(() => {
      inflight = null;
    }));

  return async () => {
    const current = cached;
    const at = now();
    if (current && current.freshUntil > at) return current.environment;
    if (current && current.usableUntil > at) {
      void refresh();
      return current.environment;
    }
    return await refresh();
  };
}

function hasPass(environment: Readonly<Record<string, string>>): boolean {
  return Object.keys(environment).some((name) => name.startsWith(PERSONAL_GIT_PASS_ENV_PREFIX));
}

/**
 * `environment` plus the gh gateway request for it: the gateway with the one
 * pass it carries (and the proxy's own pass from `proxyPass`, when it makes
 * one), else gh fails with `unavailableMessage` (or, with more than one pass,
 * because it can't pick an account).
 */
export function withPersonalGitHubGateway(
  environment: Readonly<Record<string, string>>,
  brokerOrigin: string | null,
  unavailableMessage: string,
  proxyPass?: (pass: string) => string | null,
): Readonly<Record<string, string>> {
  const passes = Object.keys(environment).filter((name) =>
    name.startsWith(PERSONAL_GIT_PASS_ENV_PREFIX),
  );
  const [passEnv] = passes;
  const ownPass = passEnv && proxyPass ? proxyPass(environment[passEnv]!) : null;
  const request =
    passes.length === 1 && passEnv && brokerOrigin
      ? { origin: brokerOrigin, passEnv, ...(ownPass ? { proxyPass: ownPass } : {}) }
      : { unavailableMessage: passes.length > 1 ? MULTIPLE_PASSES_MESSAGE : unavailableMessage };
  return { ...environment, ...githubGatewayRequestEnvironment(request) };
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

/**
 * The run's Your GitHub repositories. A set the Git selection rejects still
 * lists them, so Git for them fails with the reason where it is minted rather
 * than using the machine's own credentials.
 */
export function personalRepositoryUrisForMachine(resources: ResourceRef[]): string[] {
  try {
    return personalGitHubRepositoryUris(resources);
  } catch {
    return resources.flatMap((resource) =>
      resource.kind === "repository" && resource.connectionType === "github_personal"
        ? [resource.uri]
        : [],
    );
  }
}

/**
 * The personal Git broker as a Connected Machine reaches it: the deployment's
 * public (or explicitly configured MCP) https origin, never the Docker or
 * loopback address a local managed sandbox uses. The minted routes are moved
 * to it before they are validated, so a Connected-Machine-only or local
 * deployment with a public https origin works too. Null when there is none;
 * Git for the personal repositories then fails rather than using the
 * machine's identity.
 */
export function connectedMachinePersonalGitBrokerOrigin(settings: Settings): string | null {
  // A local launcher may point the MCP URL at a private http bridge; the
  // public https origin still works for the machine then.
  for (const value of [settings.opengeniMcpUrl, settings.publicBaseUrl]) {
    const origin = machineReachableHttpsOrigin(value);
    if (origin) return origin;
  }
  return null;
}

/** Broker routes are https only (validatedGitCredentialTransport). */
function machineReachableHttpsOrigin(value: string | null | undefined): string | null {
  if (!value) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) {
    return null;
  }
  return url.origin;
}

/** Console link where the person connects or reconnects Your GitHub; null without a console origin. */
export function personalGitHubSetupUrl(settings: Settings, workspaceId: string): string | null {
  const base =
    settings.webBaseUrl?.trim().replace(/\/+$/u, "") ||
    canonicalPublicOrigin(settings.publicBaseUrl);
  return base ? `${base}${personalGitHubSetupPath(workspaceId)}` : null;
}
