/** Names of environment variables that hold a secret, not a path to one. */
const SECRET_NAME = /(KEY|SECRET|TOKEN|PASS|CREDENTIAL|SAS)(?!.*_(FILE|PATH)$)/;
/** Shorter values (a region code, a flag) are not secrets and would garble the message. */
const SECRET_LENGTH = 4;

/**
 * Removes `secrets`, the secrets in `env` and any credentials inside URLs and
 * authorization headers from a tool's message.
 */
export function redactor(env: NodeJS.ProcessEnv, secrets: string[]): (message: string) => string {
  const named = Object.entries(env).flatMap(([name, value]) =>
    value && SECRET_NAME.test(name) ? [value] : [],
  );
  const values = [...named, ...secrets]
    .map((value) => value.trim())
    .filter((value) => value.length >= SECRET_LENGTH)
    .flatMap((value) => [value, encodeURIComponent(value), JSON.stringify(value).slice(1, -1)]);
  // Longest first, so a secret that contains another is removed whole.
  const known = [...new Set(values)].sort((a, b) => b.length - a.length);
  return (message) =>
    known
      .reduce((text, value) => text.replaceAll(value, "***"), message)
      .replace(/:\/\/[^\s/]*@/g, "://***@")
      .replace(/\?[^\s"']*=[^\s"']*/g, "?***")
      .replace(/\b(Bearer|Basic|AWS4-HMAC-SHA256|SharedKey)\s.*/gi, "$1 ***");
}
