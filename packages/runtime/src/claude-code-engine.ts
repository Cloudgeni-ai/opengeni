/**
 * Claude models run by Claude Code's own software on the local engine service.
 * The service answers in Claude's Messages format, so the account lease, its
 * limits, renewal and usage are those of every other Claude subscription turn.
 */
import type { ResolvedModelProvider, Settings } from "@opengeni/config";

type EngineSettings = Pick<
  Settings,
  "claudeCodeEngineEnabled" | "localEnginesUrl" | "localEnginesKey"
>;

function engine(settings: EngineSettings) {
  const { claudeCodeEngineEnabled: on, localEnginesUrl: url, localEnginesKey: key } = settings;
  if (!on || !url || !key) throw new Error("Claude Code isn't available right now.");
  return { url, key };
}

/** The account's provider with the service's address. Claude Code sets its own cache marks. */
export function claudeCodeProvider(
  provider: ResolvedModelProvider,
  settings: EngineSettings,
): ResolvedModelProvider {
  if (provider.anthropic?.auth !== "oauth")
    throw new Error("Claude Code runs on a connected Claude subscription only.");
  return {
    ...provider,
    baseUrl: engine(settings).url,
    anthropic: { ...provider.anthropic, cacheTtl: "off" },
  };
}

/** Sends the service's own key next to the leased account's bearer. */
export function claudeCodeFetch(settings: EngineSettings): typeof fetch {
  const { key } = engine(settings);
  return (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    headers.set("x-engine-key", key);
    return await globalThis.fetch(input, { ...init, redirect: "error", headers });
  }) as typeof fetch;
}
