/** Some permission went from missing to granted between two readings. */
const CHROME_EXTENSION_ID = /^[a-p]{32}$/u;

/**
 * The app's own extension IDs as the agent's comma-separated setting, or null
 * for none. A malformed ID is a packaging mistake, so it fails at startup
 * instead of leaving that extension silently unable to connect.
 */
export function browserExtensionIdsEnv(ids: readonly string[] | undefined): string | null {
  if (!ids?.length) return null;
  for (const id of ids) {
    if (!CHROME_EXTENSION_ID.test(id)) {
      throw new Error(`"${id}" is not a Chrome extension ID (32 letters from a to p).`);
    }
  }
  return [...new Set(ids)].join(",");
}
