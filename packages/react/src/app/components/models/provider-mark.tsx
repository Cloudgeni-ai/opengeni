import { ClaudeMark } from "../../../components/claude-mark";
import { AnthropicMark } from "../../../components/anthropic-mark";
import { OpenRouterMark } from "../../../components/openrouter-mark";
import { OpperMark } from "../../../components/opper-mark";
import { GrokMark } from "../../../components/grok-mark";
import { CursorMark } from "../../../components/cursor-mark";
import { GeminiMark } from "../../../components/gemini-mark";
import type { SVGProps } from "react";

import { BrandMark } from "../brand-mark";
import { ChatGptMark } from "../chatgpt-mark";
import { LogoTile, type LogoTileSize } from "../../../ui/logo-tile";

export type ModelProviderId =
  | "codex"
  | "supergrok"
  | "antigravity"
  | "cursor"
  | "vercel"
  | "openrouter"
  | "opper"
  | "anthropic"
  | "claude_subscription"
  /** "Claude Code (API key)": the Anthropic API-key connection, with the Claude mark. */
  | "claude_code_api"
  | "openai"
  | "azure_openai"
  /** An organization's own OpenAI-compatible endpoint: a generic API mark. */
  | "openai_compatible"
  /** Google Vertex AI: a compatible endpoint that signs in with a service account. */
  | "google_vertex";

function VercelMark(props: SVGProps<SVGSVGElement>) {
  return (
    <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" {...props}>
      <path d="M 12 3.5 22.5 20.5h-21z" />
    </svg>
  );
}

/** Microsoft Azure mark (Simple Icons path), currentColor like the other marks. */
function AzureMark(props: SVGProps<SVGSVGElement>) {
  return (
    <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" {...props}>
      <path d="M5.483 21.3H24L14.025 4.013l-3.038 8.347 5.836 6.938L5.483 21.3zM13.23 2.7L6.105 8.677 0 19.253h5.505v.014L13.23 2.7z" />
    </svg>
  );
}

/** Google Cloud mark (Simple Icons path), currentColor like the other marks. */
function GoogleCloudMark(props: SVGProps<SVGSVGElement>) {
  return (
    <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" {...props}>
      <path d="M 12.19 2.38a9.344 9.344 0 0 0-9.234 6.893c.053-.02-.055.013 0 0-3.875 2.551-3.922 8.11-.247 10.941l.006-.007-.007.03a6.717 6.717 0 0 0 4.077 1.356h5.173l.03.03h5.192c6.687.053 9.376-8.605 3.835-12.35a9.365 9.365 0 0 0-2.821-4.552l-.043.043.006-.05A9.344 9.344 0 0 0 12.19 2.38zm-.358 4.146c1.244-.04 2.518.368 3.486 1.15a5.186 5.186 0 0 1 1.862 4.078v.518c3.53-.07 3.53 5.262 0 5.193h-5.193l-.008.009v-.04H6.785a2.59 2.59 0 0 1-1.067-.23h.001a2.597 2.597 0 1 1 3.437-3.437l3.013-3.012A6.747 6.747 0 0 0 8.11 8.24c.018-.01.04-.026.054-.023a5.186 5.186 0 0 1 3.67-1.69z" />
    </svg>
  );
}

/** A generic API endpoint mark (two linked nodes), currentColor like the other marks. */
function EndpointMark(props: SVGProps<SVGSVGElement>) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      {...props}
    >
      <path d="m8 7-5 5 5 5" />
      <path d="m16 7 5 5-5 5" />
      <path d="m13.5 5-3 14" />
    </svg>
  );
}

export function ProviderMark({
  provider,
  className,
}: {
  provider: ModelProviderId;
  className?: string | undefined;
}) {
  if (provider === "codex" || provider === "openai") return <ChatGptMark className={className} />;
  if (provider === "azure_openai") return <AzureMark className={className} />;
  if (provider === "openai_compatible") return <EndpointMark className={className} />;
  if (provider === "google_vertex") return <GoogleCloudMark className={className} />;
  if (provider === "vercel") return <VercelMark className={className} />;
  if (provider === "claude_subscription" || provider === "claude_code_api")
    return <ClaudeMark className={className} />;
  if (provider === "anthropic") return <AnthropicMark className={className} />;
  if (provider === "supergrok") return <GrokMark className={className} />;
  if (provider === "antigravity") return <GeminiMark className={className} />;
  if (provider === "cursor") return <CursorMark className={className} />;
  if (provider === "opper") return <OpperMark className={className} />;
  return <OpenRouterMark className={className} />;
}

/** The provider's logo on the shared tile. Size follows the list or page it sits in. */
export function ProviderTile({
  provider,
  size,
}: {
  provider: ModelProviderId;
  size?: LogoTileSize | undefined;
}) {
  return (
    <LogoTile size={size} icon={<ProviderMark provider={provider} className="text-og-fg" />} />
  );
}

/** The Opengeni credits logo tile, shared by every credits row. */
export function OpenGeniCreditsTile({ size }: { size?: LogoTileSize | undefined }) {
  return <LogoTile size={size} icon={<BrandMark className="text-og-fg" />} name="Opengeni" />;
}
