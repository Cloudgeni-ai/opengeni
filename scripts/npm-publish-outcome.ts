/**
 * Classifies an npm publish refusal from its error code and text. Shared by
 * the stable CLI publish (`publish-unscoped-first.ts`) and the canary
 * publisher (`publish-canary.ts`); the text is only matched, never logged.
 */

/** npm refused the write because this exact version already exists or is staged. */
export function isNpmVersionConflictText(text: string): boolean {
  return /\bE409\b|\bEPUBLISHCONFLICT\b|cannot publish over (?:the )?previously (?:published|staged) version/iu.test(
    text,
  );
}

/**
 * npm certainly refused the write: it rejected the credentials or the rights
 * to publish, so no version was accepted. A timeout, a server error or an
 * unknown failure may still have been accepted.
 */
export function isNpmDefinitiveRefusalText(text: string): boolean {
  return /\bE40[0-4]\b|\bENEEDAUTH\b|\bEOTP\b/u.test(text);
}
