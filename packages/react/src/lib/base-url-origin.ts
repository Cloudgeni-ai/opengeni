/** Trim a single trailing slash so we can append clean `/paths`. */
export function originOf(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, "");
}
