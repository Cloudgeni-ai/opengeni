import { z } from "zod";
import type { WorkspaceModelKeyListPrice } from "../billing/connected-list-prices";
import { EnvBoolean } from "./env-values";

export const modelCatalogFields = {
  /** Deployment-wide override for every credit price calculated from a provider rate. */
  creditMarginBpsOverride: z.coerce.number().int().min(0).max(10_000).optional(),
  modelPricingJson: z.string().default("{}"),
  // Supported-model membership source. Database mode is resolved by the async
  // core overlay; getSettings remains synchronous and env-only.
  modelCatalogSource: z.enum(["code", "database"]).default("code"),
  // Deployment-owned workspace-facing price policy. This is deliberately
  // separate from catalog membership and upstream credential ownership.
  // Shape: { "product/model-id": "free" | "credits" }.
  modelCostPolicyJson: z.string().default("{}"),
  // Optional per-product agent guidance. Database mode replaces this with the
  // singleton document's validated modelNotes map.
  modelNotesJson: z.string().default("{}"),
  // Managed OpenRouter credential. The curated model table is injected in
  // code/catalog-document resolution and never read from host provider JSON.
  openrouterApiKey: z.string().optional(),
  // Managed Opper credential. Like OpenRouter, the reviewed Opper model table
  // is injected by code/catalog-document resolution, never host provider JSON.
  opperApiKey: z.string().optional(),
  // Code-mode host override for the managed provider model lists
  // (OPENGENI_MANAGED_MODELS_JSON): a partial catalog document carrying any of
  // `gatewayModels`, `openrouterModels`, `opperModels`, each validated by the
  // exact database catalog document entry schema. A present key replaces that
  // provider's reviewed code table; an omitted key keeps it. Read only when
  // modelCatalogSource is "code": database mode ignores it so the singleton
  // document stays the sole membership authority.
  managedModelsJson: z.string().optional(),
  // Internal, secret-free catalog overlays populated only by
  // applyModelCatalogDocument. They intentionally have no OPENGENI_* env
  // binding so database mode cannot be bypassed with a second source.
  resolvedGatewayModelsJson: z.string().optional(),
  resolvedOpenRouterModelsJson: z.string().optional(),
  resolvedOpperModelsJson: z.string().optional(),
  resolvedCodexModelsJson: z.string().optional(),
  // The catalog document's `modelDefinitions` (database mode), or the code
  // mode OPENGENI_MANAGED_MODELS_JSON `modelDefinitions`. Internal like the
  // other resolved overlays.
  resolvedModelDefinitionsJson: z.string().optional(),
  // Extra (non-built-in) model providers, declared by the host as a JSON
  // provider registry. Each entry carries its own base URL, API key, wire API
  // ("responses" | "chat") and the models it exposes. The models a client may
  // use are the UNION of the built-in provider's allowed models and every
  // registry provider's models. validateSettings parses this at boot so a
  // malformed registry / unresolvable key / id collision fails fast.
  modelProvidersJson: z.string().default("[]"),
  // Amazon Bedrock (docs/amazon-bedrock.md). A region turns it on. AWS
  // credentials come from the AWS SDK default chain, never from settings.
  bedrockRegion: z
    .string()
    .regex(
      /^(?!cn-)[a-z]{2}(-[a-z]+)+-\d+$/u,
      "must be an AWS region such as eu-west-1 (China regions are not supported)",
    )
    .optional(),
  // Bedrock runtime endpoint override, such as a VPC interface endpoint URL.
  bedrockEndpointUrl: z
    .string()
    .url()
    .refine((value) => value.startsWith("https://"), "must be an https:// URL")
    .optional(),
  // Comma-separated inference profile ids, model ids or inference-profile ARNs;
  // `<application profile ARN>=<profile id>` names the model an application
  // profile copies when discovery cannot read it.
  bedrockModels: z.string().optional(),
  // List the Claude models the account can use (ListInferenceProfiles/
  // ListFoundationModels). On unless set to false.
  bedrockModelDiscovery: EnvBoolean.optional(),
  // Opt-in per-user cost attribution: each person's requests assume this role
  // with their own session name, which AWS CUR 2.0 records per request.
  bedrockAttributionRoleArn: z
    .string()
    .regex(/^arn:aws[a-z-]*:iam::\d{12}:role\/[\w+=,.@/-]+$/u, "must be an IAM role ARN")
    .optional(),
  // Where each built-in OpenAI/Azure model processes data: a JSON object from
  // model id to residency declaration. An undeclared model uses a built-in
  // rule: Azure is unknown, never EU.
  builtinModelResidencyJson: z.string().optional(),
  // Where operator-run side-feature routes (self-hosted search, the
  // deployment's Azure voice, speech and embedding resources, an
  // OpenAI-compatible decision model) process data: route id to residency
  // declaration. Other side-feature routes use code-owned rules.
  sideFeatureResidencyJson: z.string().optional(),
  // Which data residency regions OpenAI lists each GPT-Live model on
  // (model id to ["us"|"eu"]), replacing the code default for the models it
  // names, so a newly listed model counts as EU without a release.
  gptLiveResidencyJson: z.string().optional(),
  // Per-run only, never read from the environment: set by the execution
  // overlay when the workspace is EU-only. Every model route the run resolves
  // must then have an EU residency record. See docs/eu-only-inference.md.
  requiredModelGeography: z.enum(["eu"]).optional(),
  // Per-run only, never read from the environment: an organization's list
  // prices for models the deployment configures but leaves unpriced (product
  // model id to price), set by the execution overlay. Usage estimates only,
  // never debit authority or part of a model's definition; see
  // `configuredModelListPricingSchedules`.
  organizationDeploymentModelListPrices: z
    .record(
      z.string(),
      z.custom<WorkspaceModelKeyListPrice>(
        (value) => typeof value === "object" && value !== null && "basis" in value,
      ),
    )
    .optional(),
};
