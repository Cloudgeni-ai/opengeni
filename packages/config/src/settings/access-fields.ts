import {
  BillingMode,
  EntitlementsMode,
  ProductAccessMode,
  UsageLimitsMode,
} from "@opengeni/contracts";
import { z } from "zod";
import { EnvCreditPromotionPolicy } from "../credit-promotions";
import { EnvBoolean, EnvFirstPartyMcpTools } from "./env-values";

export const accessAndLimitsFields = {
  productAccessMode: ProductAccessMode.default("local"),
  billingMode: BillingMode.default("disabled"),
  // Explicit launch gate for the one-time $10 verified self-service signup grant.
  // A migration or deployment alone must not start issuing live credits.
  // Legacy pre-0845 money switch; current signup eligibility is unconditional
  // and zero-valued. Kept for compatibility with existing deployment config.
  verifiedSignupTrialCreditsEnabled: EnvBoolean.default(false),
  creditPromotionPolicy: EnvCreditPromotionPolicy,
  entitlementsMode: EntitlementsMode.default("none"),
  usageLimitsMode: UsageLimitsMode.default("none"),
  // New allowance policies (workspace budgets, member and per-person limits).
  // On by default: this release only runs on a database past the 0977
  // migration baseline, so every API and worker beside it already enforces
  // them. `false` is an operator opt-out of new policies only; persisted ones
  // stay enforced and can still be cleared.
  usageAllowancesEnabled: EnvBoolean.default(true),
  staticEntitlementsJson: z.string().default("{}"),
  staticUsageLimitsJson: z.string().default("{}"),
  delegationSecret: z.string().optional(),
  /** The delegation secret being retired: still accepted wherever a delegated
   * token, calling-workspace proof, frame grant or cursor is verified, never
   * used to sign. Unset outside a rotation. */
  delegationSecretPrevious: z.string().optional(),
  defaultFirstPartyMcpTools: EnvFirstPartyMcpTools,
  allowedFirstPartyMcpTools: EnvFirstPartyMcpTools,
  // Deployment fact: the isolated artifact materializer workload runs and
  // drains export jobs. Without it an export is queued forever, so the export
  // tools leave the first-party ceiling. Helm sets this from
  // artifactMaterializer.enabled.
  artifactMaterializerDeployed: EnvBoolean.default(false),
  // Deployment fact: control workers convert the materializer's DOCX/PPTX
  // exports to PDF (they need its database login and LibreOffice). PDF export
  // is offered only with this and artifactMaterializerDeployed. Helm sets it
  // from artifactMaterializer.enabled and worker.enabled.
  artifactPdfConversionDeployed: EnvBoolean.default(false),
  // sandbox workspace scoped stream-token HMAC secret (sandbox contract §C.3 / stream-token availability contract).
  // When unset, the API falls back to `delegationSecret` (the same HMAC envelope
  // family, `ogs_` vs `ogd_` prefix). REQUIRED-WHEN-DESKTOP, but the absence of
  // BOTH while sandboxDesktopEnabled=true is a GRACEFUL DEGRADE (DesktopStream
  // transport:null + a loud boot warning), NOT a hard boot-fail (stream-token availability contract).
  streamTokenSecret: z.string().optional(),
  // The desktop input plane (raw stream:control writes) is OFF in v1: even a
  // holder of stream:control gets 403 until this flips. Keeps stream:control a
  // declared-but-inert permission so later hardening is a flag flip.
  streamControlEnabled: EnvBoolean.default(false),
  // Optional release-coherent bootstrap hint for custom rigs/connected machines
  // that do not carry the stock-image ogtool binary. Exact stable versions only:
  // the agent must never guess a tag or silently install `latest`.
  ogtoolPackageSpec: z
    .string()
    .regex(/^@opengeni\/ogtool@(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/u)
    .optional(),
  environmentsEncryptionKey: z.string().optional(),
  // While the encryption key is being replaced: the key stored values may still
  // be under. Read only (docs/deployment.md, "Replacing the encryption key").
  environmentsEncryptionKeyPrevious: z.string().optional(),
  // Dev/seed only: accept the `ops_fake_healthy` / `ops_fake_sync_error`
  // 1Password tokens, backed by the in-memory fake provider. The managed
  // product posture refuses to start with it set (OP-7).
  onePasswordFakeTokens: EnvBoolean.default(false),
  // Operator-installed official pass-cli; never auto-download or resolve an
  // agent-controlled executable from PATH. The adapter verifies its version.
  protonPassCliPath: z
    .string()
    .trim()
    .min(1)
    .max(1_024)
    .refine(
      (value) => value.startsWith("/") || /^[a-z]:[\\/]/i.test(value),
      "Proton Pass CLI path must be absolute",
    )
    .optional(),
};
