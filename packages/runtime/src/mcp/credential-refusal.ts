import { parseWwwAuthenticate } from "./auth-needed";

/** A refusal is a short sentence; anything longer is a page, not an answer. */
const MAX_REFUSAL_BYTES = 8 * 1024;

const NAMES_CREDENTIAL =
  /\b(?:api[\s_-]?keys?|access[\s_-]?keys?|access[\s_-]?tokens?|auth(?:entication|orization)?[\s_-]?tokens?|bearer|credentials?|invalid[\s_-]?(?:tokens?|keys?)|(?:tokens?|keys?) (?:is |has |was |are )?(?:been )?(?:not valid|invalid|revoked|expired|disabled|deactivated|deleted|not accepted))\b/iu;

/**
 * Reasons that pass on their own, or that concern something other than the
 * credential, even when the sentence mentions it ("API key rate limit
 * exceeded", "API key is not allowed from this IP address").
 */
const CAN_PASS_OR_IS_ELSEWHERE =
  /\b(?:quotas?|limit(?:s|ed)?|throttl\w*|exceeded|too many|credits?|billing|payment|temporar\w*|try again|retry|later|maintenance|unavailable|unable|missing|verif(?:y|ied)|paused|upgrad\w*|csrf|xsrf|captcha|ip|ips|origin|referr?er|country|region|scopes?|permissions?)\b/iu;

/** Read at most `MAX_REFUSAL_BYTES` of a copy; null when there is more, or it can't be read. */
async function shortBodyText(response: Response): Promise<string | null> {
  const reader = response.clone().body?.getReader();
  if (!reader) return "";
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return text + decoder.decode();
      bytes += value.byteLength;
      if (bytes > MAX_REFUSAL_BYTES) {
        // Not awaited: a copy's cancel settles only with the original's.
        void reader.cancel().catch(() => undefined);
        return null;
      }
      text += decoder.decode(value, { stream: true });
    }
  } catch {
    return null;
  }
}

/**
 * Whether a server's 403 says the credential itself isn't accepted, for
 * example "This API key has been revoked" or an `invalid_token` challenge. A
 * bare 403, an HTML page (a firewall), a missing scope, a limit or a blocked
 * address doesn't: those can pass, or concern something else. The response
 * stays readable.
 */
export async function forbiddenCredentialRefusal(response: Response): Promise<boolean> {
  if (response.status !== 403) return false;
  const challenge = parseWwwAuthenticate(response.headers.get("www-authenticate"));
  if (challenge.error) return challenge.error === "invalid_token";
  if (/\bhtml\b/iu.test(response.headers.get("content-type") ?? "")) return false;
  const text = (await shortBodyText(response))?.replaceAll("_", " ");
  return !!text && NAMES_CREDENTIAL.test(text) && !CAN_PASS_OR_IS_ELSEWHERE.test(text);
}
