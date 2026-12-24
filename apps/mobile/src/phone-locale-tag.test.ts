import { expect, test } from "bun:test";
import { phoneLocaleTag } from "./phone-locale-tag";

const tag = (locale: unknown, clock: { force24Hours?: unknown; force12Hours?: unknown } = {}) =>
  phoneLocaleTag({ locale, force24Hours: undefined, force12Hours: undefined, ...clock });

test("dates are written as the phone's region writes them", () => {
  // As an iPhone in English, set to Norway, keeps it.
  expect(tag("en_001@rg=nozzzz")).toBe("en-NO");
  expect(tag("en_US")).toBe("en-US");
  expect(tag("nb_NO")).toBe("nb-NO");
  expect(tag("zh-Hant_TW")).toBe("zh-Hant-TW");
  expect(tag("en_US@calendar=buddhist;rg=gbzzzz")).toBe("en-GB");
  expect(tag("de")).toBe("de");
});

test("a clock the person chose themselves wins over the region's", () => {
  expect(tag("en_US", { force24Hours: 1 })).toBe("en-US-u-hc-h23");
  expect(tag("en_001@rg=nozzzz", { force12Hours: true })).toBe("en-NO-u-hc-h12");
  const at = new Date(2026, 11, 24, 17, 5);
  const time = new Intl.DateTimeFormat(tag("en_US", { force24Hours: 1 }), { timeStyle: "short" });
  expect(time.format(at)).toBe("17:05");
});

test("nothing usable leaves the default", () => {
  expect(tag(undefined)).toBeUndefined();
  expect(tag("")).toBeUndefined();
  expect(tag(7)).toBeUndefined();
});
