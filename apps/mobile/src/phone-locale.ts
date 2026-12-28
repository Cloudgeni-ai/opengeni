import { Platform, Settings } from "react-native";
import { phoneLocaleTag } from "./phone-locale-tag";

/** The locale the person's phone writes dates and times in; undefined is the default. */
export function phoneLocale(): string | undefined {
  if (Platform.OS !== "ios") return undefined;
  return phoneLocaleTag({
    locale: Settings.get("AppleLocale"),
    force24Hours: Settings.get("AppleICUForce24HourTime"),
    force12Hours: Settings.get("AppleICUForce12HourTime"),
  });
}
