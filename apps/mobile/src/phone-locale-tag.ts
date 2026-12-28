/** What iOS keeps about the person's language, region and clock. */
export type AppleLocaleSettings = {
  /** `en_NO`, or `en_001@rg=nozzzz` when the region is not the language's own. */
  locale: unknown;
  /** Set only when the person changed the clock from what their region uses. */
  force24Hours: unknown;
  force12Hours: unknown;
};

/**
 * The locale to write dates and times in: the person's language as their
 * region writes it, with their own choice of clock. JavaScript's default
 * locale has the language alone, so an English phone in Norway got "5:00 PM"
 * under a status bar that says 17:00. Undefined, the default, when unknown.
 */
export function phoneLocaleTag(settings: AppleLocaleSettings): string | undefined {
  if (typeof settings.locale !== "string") return undefined;
  const [name = "", keywords = ""] = settings.locale.split("@");
  const [language, ...rest] = name.split(/[_-]/u);
  if (!language || !/^[a-z]{2,3}$/iu.test(language)) return undefined;
  const script = rest.find((part) => /^[a-z]{4}$/iu.test(part));
  const chosen = /(?:^|;)rg=([a-z]{2})zzzz/iu.exec(keywords)?.[1]?.toUpperCase();
  const region = chosen ?? rest.find((part) => /^(?:[a-z]{2}|\d{3})$/iu.test(part));
  const clock = settings.force24Hours ? "h23" : settings.force12Hours ? "h12" : null;
  const tag = [language, script, region].filter(Boolean).join("-");
  return clock ? `${tag}-u-hc-${clock}` : tag;
}
