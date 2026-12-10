import { AzureOpenAIEndpoint, DirectModelName } from "@opengeni/contracts";
import type { OrganizationModelCatalogProviderKind as ProviderKind } from "@opengeni/sdk";
import type { ProviderPresentation } from "@/components/ai-gateway-connection";
import { readAzureOpenAIAddress } from "./azure-endpoint";

/** An exact OpenAI model ID or Azure deployment name, as the API checks it. */
function directModelNameProblem(value: string, noun: "model ID" | "deployment name") {
  if (!value) return `Enter the ${noun}.`;
  return DirectModelName.safeParse(value).success
    ? null
    : `Enter the exact ${noun}: letters, numbers, dots, underscores or hyphens.`;
}

// Dependency-free presentation data shared by workspace and organization connections.
export const ORGANIZATION_PROVIDER_META: Record<
  ProviderKind,
  ProviderPresentation & { shortName: string }
> = {
  anthropic: {
    title: "Anthropic API",
    shortName: "Anthropic",
    provider: "anthropic",
    billedTo: "The organization's Anthropic API account",
    summary: "Use Claude with an API key. Usage is billed by Anthropic.",
    keyHelp:
      "Create a key in the Anthropic Console. Claude subscription tokens belong in the separate Claude subscription connection.",
    keyAriaLabel: "Anthropic API key",
    credentialLabelText: "API key",
    customModelsHeading: "Claude models",
    customModelsDescription:
      "Choose models for your workspaces. Availability depends on your Anthropic account.",
    customModelInputAriaLabel: "Anthropic model ID",
    customModelPlaceholder: "Claude model ID",
    emptyCustomModelsDescription: "Add a Claude model to make it available in your workspaces.",
    readyModelDescription: "Available where connection access allows",
    waitingModelDescription: "Waiting for an Anthropic API key",
    unavailableModelDescription: "Connection status unavailable",
    modelToastName: "Claude model",
    connectionManagerDescription: "",
  },
  claude_subscription: {
    title: "Claude subscription",
    shortName: "Claude",
    provider: "claude_subscription",
    billedTo: "The connected Claude subscription",
    summary: "Use your Claude plan in Opengeni. Sign in to check usage and reset times.",
    keyHelp:
      "Run claude setup-token in your terminal, then paste the token here. The token uses your subscription limits. Replace it when it expires or is revoked; Opengeni does not refresh setup tokens.",
    keyAriaLabel: "Claude subscription setup token",
    credentialLabelText: "Sign-in",
    customModelsHeading: "Claude models",
    customModelsDescription:
      "Choose models for your workspaces. Availability depends on your Claude plan.",
    customModelInputAriaLabel: "Claude subscription model ID",
    customModelPlaceholder: "Claude model ID",
    emptyCustomModelsDescription: "Add a Claude model to make it available in your workspaces.",
    readyModelDescription: "Uses the connected Claude subscription",
    waitingModelDescription: "Waiting for a setup token",
    unavailableModelDescription: "Connection status unavailable",
    modelToastName: "Claude model",
    connectionManagerDescription: "",
  },
  vercel_gateway: {
    title: "Vercel AI Gateway",
    shortName: "Gateway",
    provider: "vercel",
    billedTo: "The organization's Vercel account",
    summary:
      "Use models through the organization's Vercel account in shared workspaces, billed to Vercel.",
    keyHelp: "Create one in Vercel under AI Gateway, then API keys.",
    keyAriaLabel: "Organization Vercel AI Gateway API key",
    customModelsHeading: "Custom models",
    customModelsDescription:
      "Exact Vercel model slugs shared workspaces can pick. Workspace Allowed models can limit them further.",
    customModelInputAriaLabel: "Vercel AI Gateway organization model slug",
    customModelPlaceholder: "anthropic/claude-sonnet-4.6",
    emptyCustomModelsDescription: "No custom models yet. Add one to offer it in shared workspaces.",
    readyModelDescription: "Ready in shared workspaces",
    waitingModelDescription: "Waiting for a Gateway key",
    unavailableModelDescription: "Connection status unavailable",
    modelToastName: "Vercel AI Gateway model",
    connectionManagerDescription: "",
  },
  openrouter: {
    title: "OpenRouter",
    shortName: "OpenRouter",
    provider: "openrouter",
    billedTo: "The organization's OpenRouter account",
    summary:
      "Use models through the organization's OpenRouter account in shared workspaces, billed to OpenRouter.",
    keyHelp: "Create one on openrouter.ai under Keys.",
    keyAriaLabel: "Organization OpenRouter API key",
    customModelsHeading: "Custom models",
    customModelsDescription:
      "Exact OpenRouter model slugs shared workspaces can pick. Separate from deployment-provided OpenRouter models.",
    customModelInputAriaLabel: "OpenRouter organization model slug",
    customModelPlaceholder: "anthropic/claude-sonnet-4.6",
    emptyCustomModelsDescription: "No custom models yet. Add one to offer it in shared workspaces.",
    readyModelDescription: "Ready in shared workspaces",
    waitingModelDescription: "Waiting for an OpenRouter key",
    unavailableModelDescription: "Connection status unavailable",
    modelToastName: "OpenRouter model",
    connectionManagerDescription: "",
  },
  opper: {
    title: "Opper",
    shortName: "Opper",
    provider: "opper",
    billedTo: "The organization's Opper account",
    summary:
      "Use models through the organization's Opper account in shared workspaces, billed to Opper.",
    keyHelp: "Create one at platform.opper.ai under API keys.",
    keyAriaLabel: "Organization Opper API key",
    customModelsHeading: "Custom models",
    customModelsDescription:
      "Exact Opper model ids shared workspaces can pick: a pool such as gemini-3.8-flash or a pinned route such as aws/claude-opus-5-5. Separate from deployment-provided Opper models.",
    customModelInputAriaLabel: "Opper organization model id",
    customModelPlaceholder: "aws/claude-opus-5-5",
    emptyCustomModelsDescription: "No custom models yet. Add one to offer it in shared workspaces.",
    readyModelDescription: "Ready in shared workspaces",
    waitingModelDescription: "Waiting for an Opper key",
    unavailableModelDescription: "Connection status unavailable",
    modelToastName: "Opper model",
    connectionManagerDescription: "",
  },
  openai: {
    title: "OpenAI API",
    shortName: "OpenAI",
    provider: "openai",
    billedTo: "The organization's OpenAI API account",
    summary:
      "Use models through the organization's OpenAI API key in shared workspaces, billed to OpenAI.",
    connectSummary: "Use OpenAI models with your own API key. Usage is billed by OpenAI.",
    keyHelp: "Create one at platform.openai.com under API keys.",
    keyAriaLabel: "OpenAI API key",
    firstModelField: {
      label: "Model",
      hint: "The exact OpenAI model ID to use, as in the API.",
      placeholder: "gpt-6.2-sol",
      initialValue: "gpt-6.2-sol",
      validate: (value) => directModelNameProblem(value, "model ID"),
    },
    customModelsHeading: "Models",
    customModelsDescription:
      "Exact OpenAI model IDs shared workspaces can pick. Each one is checked with the organization's key before it is saved.",
    customModelsAfterConnect: "Models can be added after OpenAI is connected.",
    customModelInputAriaLabel: "OpenAI model ID",
    customModelPlaceholder: "gpt-6.2-sol",
    emptyCustomModelsDescription: "No models yet. Add one to offer it in shared workspaces.",
    readyModelDescription: "Ready in shared workspaces",
    waitingModelDescription: "Waiting for an OpenAI key",
    unavailableModelDescription: "Connection status unavailable",
    modelToastName: "OpenAI model",
    connectionManagerDescription: "",
  },
  azure_openai: {
    title: "Azure OpenAI",
    shortName: "Azure OpenAI",
    provider: "azure_openai",
    billedTo: "The organization's Azure OpenAI account",
    summary:
      "Use your Azure OpenAI deployments in shared workspaces, billed to the organization's Azure account.",
    connectSummary:
      "Use your Azure OpenAI or Microsoft Foundry deployments. Usage is billed to your Azure subscription.",
    keyHelp:
      "In the Azure portal or Microsoft Foundry, it's next to the endpoint (Keys and Endpoint).",
    keyAriaLabel: "Azure OpenAI API key",
    endpointField: {
      label: "Endpoint",
      ariaLabel: "Azure OpenAI endpoint",
      placeholder: "https://RESOURCE.openai.azure.com",
      hint: "Paste your resource's endpoint, or a deployment's Target URI from Microsoft Foundry.",
      read: (value) => {
        const address = readAzureOpenAIAddress(value);
        return address ? { endpoint: address.endpoint, model: address.deployment } : null;
      },
      validate: (value) =>
        AzureOpenAIEndpoint.safeParse(value).success
          ? null
          : "Paste the endpoint of your Azure OpenAI or Foundry resource, like https://RESOURCE.openai.azure.com.",
    },
    firstModelField: {
      label: "Deployment name",
      hint: "Filled in from a Target URI. Otherwise, copy it from Deployments in Microsoft Foundry.",
      placeholder: "gpt-6.2-sol",
      validate: (value) => directModelNameProblem(value, "deployment name"),
    },
    customModelNoun: "deployment",
    customModelsHeading: "Deployments",
    customModelsDescription:
      "Exact Azure deployment names shared workspaces can pick. Each one is checked against the organization's endpoint before it is saved.",
    customModelsAfterConnect: "Deployments can be added after Azure OpenAI is connected.",
    customModelInputAriaLabel: "Azure OpenAI deployment name",
    customModelPlaceholder: "gpt-6.2-sol",
    emptyCustomModelsDescription: "No deployments yet. Add one to offer it in shared workspaces.",
    readyModelDescription: "Ready in shared workspaces",
    waitingModelDescription: "Waiting for an Azure OpenAI key",
    unavailableModelDescription: "Connection status unavailable",
    modelToastName: "Azure OpenAI deployment",
    connectionManagerDescription: "",
  },
};
