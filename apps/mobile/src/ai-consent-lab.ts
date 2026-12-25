// Labs only: the AI-provider permission without a server.
import { OpenGeniApiError } from "@opengeni/sdk";
import {
  createAiConsentGate,
  type AiConsentDisclosure,
  type AiConsentGate,
  type AiConsentStatus,
} from "./ai-consent-gate";

const providers = ["Anthropic", "Microsoft Azure", "OpenAI"];
const disclosure = (version: string): AiConsentDisclosure => ({
  version,
  title: "Allow sharing with AI providers?",
  body: `To run AI features, Opengeni sends your messages, attached files, tool results, and voice to third-party AI providers: ${providers.join(", ")}. If you or your organization connect your own AI subscription or API key, that provider receives this data too. This data can include personal information. You can withdraw permission at any time in Settings.`,
  providers,
  privacyUrl: "https://opengeni.ai/privacy",
});
const notAllowed = (version = "a".repeat(64)): AiConsentStatus => ({
  required: true,
  disclosure: disclosure(version),
  consent: null,
});
const allowed = (): AiConsentStatus => ({
  required: false,
  disclosure: disclosure("a".repeat(64)),
  consent: { version: "a".repeat(64), grantedAt: "2026-11-26T12:00:00.000Z", platform: "ios" },
});

/** A gate over example data; its first Allow can name a text that changed meanwhile. */
export function aiConsentLabGate(
  options: { allowed?: boolean; changes?: boolean } = {},
): AiConsentGate {
  let current = options.allowed ? allowed() : notAllowed();
  let grants = 0;
  return createAiConsentGate({
    read: async () => current,
    grant: async () => {
      grants += 1;
      // The first Allow names text that changed meanwhile, as the server answers then.
      if (options.changes && grants === 1) {
        current = notAllowed("b".repeat(64));
        throw new OpenGeniApiError(
          409,
          JSON.stringify({
            error: {
              code: "conflict",
              message: "The disclosure changed.",
              details: { code: "ai_processing_consent_version_mismatch" },
            },
          }),
          { mutation: true },
        );
      }
      current = allowed();
      return current;
    },
    withdraw: async () => {
      current = notAllowed();
      return current;
    },
  });
}
