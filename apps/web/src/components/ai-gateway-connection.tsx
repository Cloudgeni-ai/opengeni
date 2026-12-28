import { useAppContext } from "@opengeni/react/app/app-context";
import type { ChatClient } from "@opengeni/sdk";
import type { OpenGeniBrowserClient } from "@opengeni/sdk/browser";
import { useState } from "react";
import {
  ProviderConnectPage,
  ProviderConnectionPage,
} from "./ai-gateway-connection/connection-pages";
import {
  OPENROUTER_CONFIG,
  OPPER_CONFIG,
  type ProviderConnectionConfig,
  type ProviderConnectionProps,
  VERCEL_AI_GATEWAY_CONFIG,
} from "./ai-gateway-connection/providers";
import { useProviderConnection } from "./ai-gateway-connection/use-provider-connection";

export * from "./ai-gateway-connection/connection-pages";
export * from "./ai-gateway-connection/custom-models";
export * from "./ai-gateway-connection/key-dialogs";
export * from "./ai-gateway-connection/provider-status";
export {
  isProviderConnection,
  type ProviderConnectionProps,
  PROVIDER_CONNECTION_CONFIGS,
  type ProviderConnection,
  type ProviderPresentation,
  type ProviderEndpointField,
  type ProviderFirstModelField,
  type CustomModelLike,
  type ProviderConnectionView,
} from "./ai-gateway-connection/providers";
export * from "./ai-gateway-connection/use-provider-connection";

/* ----------------------------------------------------------------------------
   Standalone: the provider's page with its own data, for fixtures and places
   outside Settings > Models.
   -------------------------------------------------------------------------- */

export function AiGatewayConnectionCard(props: ProviderConnectionProps) {
  const client = useAppContext().client;
  return <AiGatewayConnectionCardWithClient key={props.workspaceId} {...props} client={client} />;
}

/** Isolated product fixture seam; production uses useProviderConnection on the Models page. */
export function AiGatewayConnectionCardWithClient(
  props: ProviderConnectionProps & { client: ChatClient<OpenGeniBrowserClient> },
) {
  return <StandaloneProviderConnection {...props} config={VERCEL_AI_GATEWAY_CONFIG} />;
}

export function OpenRouterConnectionCard(props: ProviderConnectionProps) {
  const client = useAppContext().client;
  return <OpenRouterConnectionCardWithClient key={props.workspaceId} {...props} client={client} />;
}

/** Isolated product fixture seam; production uses useProviderConnection on the Models page. */
export function OpenRouterConnectionCardWithClient(
  props: ProviderConnectionProps & { client: ChatClient<OpenGeniBrowserClient> },
) {
  return <StandaloneProviderConnection {...props} config={OPENROUTER_CONFIG} />;
}

export function OpperConnectionCard(props: ProviderConnectionProps) {
  const client = useAppContext().client;
  return <OpperConnectionCardWithClient key={props.workspaceId} {...props} client={client} />;
}

/** Isolated product fixture seam; production uses useProviderConnection on the Models page. */
export function OpperConnectionCardWithClient(
  props: ProviderConnectionProps & { client: ChatClient<OpenGeniBrowserClient> },
) {
  return <StandaloneProviderConnection {...props} config={OPPER_CONFIG} />;
}

function StandaloneProviderConnection(
  props: ProviderConnectionProps & {
    client: ChatClient<OpenGeniBrowserClient>;
    config: ProviderConnectionConfig;
  },
) {
  const state = useProviderConnection(props);
  const [connecting, setConnecting] = useState(false);
  if (state.hidden) return null;
  if (connecting) {
    return (
      <ProviderConnectPage
        state={state}
        onClose={() => setConnecting(false)}
        onConnected={() => setConnecting(false)}
      />
    );
  }
  return <ProviderConnectionPage state={state} onConnect={() => setConnecting(true)} />;
}
