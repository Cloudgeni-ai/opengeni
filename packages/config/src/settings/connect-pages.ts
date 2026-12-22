import { errorMessage } from "@opengeni/contracts/values";
import { z } from "zod";

export const IntegrationOAuthClientConfigSchema = z.object({
  clientId: z.string().min(1),
  clientSecret: z.string().min(1).optional(),
  tokenEndpointAuthMethod: z
    .enum(["none", "client_secret_post", "client_secret_basic"])
    .default("none"),
  /**
   * False stops sign-ins through this client from sending the RFC 8707
   * `resource` parameter (and refreshes from sending it again). Microsoft
   * identity platform v2 rejects or mishandles `resource` alongside
   * `api://.../.default`-style scopes. Omitted keeps the profile's default.
   */
  sendResourceParameter: z.boolean().optional(),
});

export type IntegrationOAuthClientConfig = z.infer<typeof IntegrationOAuthClientConfigSchema>;

const resultPageLine = z.string().trim().min(1).max(500);

/**
 * Wording for the API's own result pages, which no app renders and so no
 * app's message catalog reaches: the page a sign-in popup ends on and the
 * page an administrator sees after the organization approval link. Every
 * field is optional; what is left out stays in English. `lang` names the
 * language of the given words (a BCP 47 tag such as `nb`).
 */
export const ConnectResultPageTextSchema = z
  .object({
    lang: z
      .string()
      .regex(/^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*$/u)
      .optional(),
    signInFinishedTitle: resultPageLine.optional(),
    signInFinishedBody: resultPageLine.optional(),
    adminApprovedTitle: resultPageLine.optional(),
    adminApprovedBody: resultPageLine.optional(),
    adminNotApprovedTitle: resultPageLine.optional(),
    adminNotApprovedBody: resultPageLine.optional(),
    closeWindow: resultPageLine.optional(),
  })
  .strict();

export type ConnectResultPageText = z.infer<typeof ConnectResultPageTextSchema>;

/** The deployment's wording for the API's result pages (empty: English). */
export function parseConnectResultPageTextJson(raw: string | undefined): ConnectResultPageText {
  if (!raw?.trim()) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(
      `OPENGENI_CONNECT_RESULT_PAGE_TEXT_JSON must be valid JSON: ${errorMessage(error)}`,
      { cause: error },
    );
  }
  const result = ConnectResultPageTextSchema.safeParse(parsed);
  if (!result.success)
    throw new Error(`OPENGENI_CONNECT_RESULT_PAGE_TEXT_JSON is invalid: ${result.error.message}`);
  return result.data;
}
