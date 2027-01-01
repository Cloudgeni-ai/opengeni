import { COMPATIBLE_ENDPOINT_CHOICE } from "@/components/models/organization-compatible-endpoints";
import { GATEWAYS } from "@/components/models/organization-models-list";
import {
  type ProviderConnectChoice,
  ProviderConnectList,
  providerPaymentSummary,
} from "@/components/models/provider-connect-list";
import { ORGANIZATION_PROVIDER_META } from "@/components/models/provider-metadata";
import { VERTEX_AI_CHOICE } from "@/components/models/vertex-ai-connect";
import type { GatewayId } from "@opengeni/react/app/lib/models-route";
import { DetailPage, DetailPageHeader } from "@opengeni/react/ui/detail-page";
import { EmptyState } from "@opengeni/react/ui/empty-state";
import { FLUSH_DETAIL_PAGE_CLASS } from "@opengeni/react/ui/flush-form-page";
import { ANTIGRAVITY_NAME } from "../antigravity-models";
import { CURSOR_NAME } from "../cursor-models";
import { ORGANIZATION_KIND } from "./organization-accounts";

type ConnectChoice =
  | "antigravity"
  | "cursor"
  | "anthropic"
  | "claude_subscription"
  | "claude_code_api"
  | "codex"
  | "supergrok"
  | "vercel"
  | "openrouter"
  | "opper"
  | "openai"
  | "azure_openai"
  | "google_vertex"
  | "openai_compatible";

/** Providers people connect with their own subscription, which needs a paid plan to use. */
export function subscriptionProvider(provider: string): boolean {
  return provider === "codex" || provider === "supergrok" || provider === "claude_subscription";
}

/** API keys at a shared workspace are a setting, so its admins add them. */
export const API_KEYS_FOR_ADMINS: ConnectChoiceState = {
  unavailable: "Only admins can add API keys",
};

/** Connect provider's choices: the same providers for every page and viewer. */
export function connectChoices({
  subscriptions,
  claudeCodeApiEnabled,
  gateway,
  compatible,
}: {
  subscriptions: {
    grokUnavailable: boolean;
    claudeEnabled: boolean;
    googleEnabled: boolean;
    cursorEnabled: boolean;
  };
  /** The "Claude Code (API key)" row is offered (a deployment flag). */
  claudeCodeApiEnabled: boolean;
  gateway: (id: GatewayId) => ConnectChoiceState | undefined;
  compatible: ConnectChoiceState | undefined;
}): Partial<Record<ConnectChoice, ConnectChoiceState>> {
  const choices: Partial<Record<ConnectChoice, ConnectChoiceState>> = {
    codex: "available",
    supergrok: subscriptions.grokUnavailable
      ? { unavailable: "Not enabled on this server" }
      : "available",
  };
  if (subscriptions.claudeEnabled) choices.claude_subscription = "available";
  if (subscriptions.cursorEnabled) choices.cursor = "available";
  if (subscriptions.googleEnabled) choices.antigravity = "available";
  // The same Anthropic API-key connection as the Anthropic row, so it is
  // available, connected or unavailable exactly when that row is.
  const claudeCodeApi = claudeCodeApiEnabled ? gateway("anthropic") : undefined;
  if (claudeCodeApi) choices.claude_code_api = claudeCodeApi;
  for (const id of GATEWAYS) {
    const state = gateway(id);
    if (state) choices[id] = state;
  }
  // Vertex AI is a compatible endpoint, so it is offered exactly when one is.
  if (compatible) choices.google_vertex = compatible;
  if (compatible) choices.openai_compatible = compatible;
  return choices;
}

/** What a viewer can do with one provider in Connect provider. */
export type ConnectChoiceState =
  | "available"
  /** Already connected: its row opens its page. */
  | "connected"
  /** The row stays, disabled, saying why. */
  | { unavailable: string };

/**
 * Every provider people connect, in one order and with one wording, on the
 * organization's Models page and on a workspace's. Subscriptions first, then
 * the cloud and API keys, then any OpenAI-compatible endpoint.
 */
const CONNECT_CHOICES: readonly {
  id: ConnectChoice;
  title: string;
  summary: string;
  note?: string;
}[] = [
  { id: "codex", title: "Codex", summary: providerPaymentSummary("codex", "Codex") },
  { id: "claude_subscription", title: "Claude subscription", summary: "Pay with your Claude plan" },
  {
    id: "claude_code_api",
    title: "Claude Code (API key)",
    summary: "Use the API credits your Claude plan includes",
    note: "Max and Team plans",
  },
  {
    id: "supergrok",
    title: "SuperGrok",
    summary: providerPaymentSummary("supergrok", "SuperGrok"),
  },
  {
    id: "cursor",
    title: CURSOR_NAME,
    summary: providerPaymentSummary("cursor", CURSOR_NAME),
    note: "Only you",
  },
  {
    id: "antigravity",
    title: ANTIGRAVITY_NAME,
    summary: providerPaymentSummary("antigravity", ANTIGRAVITY_NAME),
    note: "Only you",
  },
  ...(["azure_openai", "openai", "anthropic", "openrouter", "vercel", "opper"] as const).map(
    (id) => {
      const title = ORGANIZATION_PROVIDER_META[ORGANIZATION_KIND[id]].title;
      return { id, title, summary: providerPaymentSummary(id, title) };
    },
  ),
  { id: "google_vertex", title: VERTEX_AI_CHOICE.title, summary: VERTEX_AI_CHOICE.summary },
  {
    id: "openai_compatible",
    title: COMPATIBLE_ENDPOINT_CHOICE.title,
    summary: COMPATIBLE_ENDPOINT_CHOICE.summary,
  },
];

/** Providers whose connected row opens their page instead of a new connect step. */
const OPENS_WHEN_CONNECTED: ReadonlySet<ConnectChoice> = new Set([
  "vercel",
  "openrouter",
  "opper",
  "openai",
  "azure_openai",
  "anthropic",
  "claude_subscription",
  "claude_code_api",
]);

/**
 * Connect provider: every provider as a row (logo, name, how you pay), the
 * same list wherever it is opened. A row opens that provider's own connect
 * step; a provider that is already connected opens its page instead. A
 * provider the viewer can't connect here stays in the list, disabled, with the
 * reason, so people know it exists; one missing from `choices` isn't offered.
 */
export function ConnectPickerPage({
  title,
  subtitle,
  choices,
  codexNote,
  backLabel = "Models",
  onClose,
  onPick,
  onOpenConnected,
}: {
  title: string;
  subtitle: string;
  /** What the viewer can do with each provider; a missing one isn't listed. */
  choices: Partial<Record<ConnectChoice, ConnectChoiceState>>;
  /** A second fact on the Codex row: what connecting it here changes. */
  codexNote?: string | undefined;
  backLabel?: string;
  onClose: () => void;
  onPick: (provider: ConnectChoice) => void;
  /** Opens a provider that is already connected. */
  onOpenConnected?: ((provider: GatewayId) => void) | undefined;
}) {
  const rows: ProviderConnectChoice[] = CONNECT_CHOICES.flatMap((choice) => {
    const state = choices[choice.id];
    if (!state) return [];
    return [
      {
        ...choice,
        ...(choice.id === "codex" && codexNote ? { note: codexNote } : {}),
        ...(choice.id === "openai_compatible" ? { note: COMPATIBLE_ENDPOINT_CHOICE.note } : {}),
        ...(choice.id === "google_vertex" ? { note: VERTEX_AI_CHOICE.note } : {}),
        connected: state === "connected",
        unavailable: typeof state === "object" ? state.unavailable : undefined,
      },
    ];
  });
  return (
    <DetailPage
      back={{ label: backLabel, onClick: onClose }}
      // The same room above the back link as the connect step it opens
      // (`connectStep`), so going on to a provider doesn't move it.
      className={`${FLUSH_DETAIL_PAGE_CLASS} pt-4`}
    >
      <DetailPageHeader
        title={title}
        meta={<p className="m-0 text-sm text-fg-muted">{subtitle}</p>}
      />
      <div className="mt-6 min-w-0">
        {rows.length === 0 ? (
          <EmptyState
            variant="inline"
            title="Nothing to connect."
            description="Only people who can manage connections can add an account."
          />
        ) : (
          <ProviderConnectList
            choices={rows}
            onOpen={(choice) =>
              choice.connected && OPENS_WHEN_CONNECTED.has(choice.id as ConnectChoice)
                ? // Claude Code (API key) is the Anthropic connection.
                  onOpenConnected?.(
                    (choice.id === "claude_code_api" ? "anthropic" : choice.id) as GatewayId,
                  )
                : onPick(choice.id as ConnectChoice)
            }
          />
        )}
      </div>
    </DetailPage>
  );
}
