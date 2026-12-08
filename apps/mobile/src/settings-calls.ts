import type { SettingsSection } from "@/settings-model";

/** The Organization settings row's subtitle: the organization pages people open most. */
export const ORGANIZATION_SETTINGS_SUBTITLE = "Members, models and billing";
/** The row that opens the web's Account page (sign-in methods, passkeys, privacy). */
export const ACCOUNT_ROW_TITLE = "Account";

export interface CallTargetChoice<Id extends string> {
  id: Id;
  title: string;
  subtitle: string;
}

/**
 * Settings > Calls: where calls from outside the app go, then, where the phone
 * offers it, the wake phrase that starts one. One section for both, so
 * everything about calls is in one place.
 */
export function callsSettingsSection<Id extends string>(input: {
  targets: readonly CallTargetChoice<Id>[];
  selected: Id;
  onChoose: (id: Id) => void;
  /** The assistant's name when the wake phrase can be set up here; null otherwise. */
  wakePhraseName: string | null;
  onSetUpWakePhrase: () => void;
}): SettingsSection {
  const wake = input.wakePhraseName;
  return {
    id: "calls",
    title: "Calls",
    footer: `Calls from the Phone app's recents, Siri, the home-screen action and Shortcuts (opengeni://call) go here. Calling from a session always talks to that session.${
      wake
        ? ` Say a phrase of your own, like “Hey ${wake}”, and a call starts without touching the phone.`
        : ""
    }`,
    rows: [
      ...input.targets.map((each) => ({
        kind: "choice" as const,
        id: `calls-${each.id}`,
        title: each.title,
        subtitle: each.subtitle,
        selected: input.selected === each.id,
        onPress: () => input.onChoose(each.id),
      })),
      ...(wake
        ? [
            {
              kind: "action" as const,
              id: "wake-phrase",
              title: `Set up “Hey ${wake}”`,
              symbol: "waveform" as const,
              onPress: input.onSetUpWakePhrase,
            },
          ]
        : []),
    ],
  };
}
