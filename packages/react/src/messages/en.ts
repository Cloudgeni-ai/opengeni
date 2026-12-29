import { artifactsMessages } from "./en/files-and-apps";
import { automationsMessages } from "./en/automations";
import { browserAndComputerMessages } from "./en/browser-and-computer";
import { commonMessages } from "./en/common";
import { composerMessages } from "./en/composer";
import { connectionsMessages } from "./en/connections";
import { decisionCardsMessages } from "./en/decision-cards";
import { machinesMessages } from "./en/machines";
import { meetingsMessages } from "./en/meetings";
import { nativeMessages } from "./en/native";
import { questionsMessages } from "./en/questions";
import { sessionsMessages } from "./en/sessions";
import { timelineMessages } from "./en/timeline";

/**
 * The complete English catalog: the default text of every component, and the reference for
 * translations. Keys start with the component or module that renders them; `en/` holds them by area.
 */
export const englishMessages = {
  ...artifactsMessages,
  ...automationsMessages,
  ...browserAndComputerMessages,
  ...commonMessages,
  ...composerMessages,
  ...connectionsMessages,
  ...decisionCardsMessages,
  ...machinesMessages,
  ...meetingsMessages,
  ...nativeMessages,
  ...questionsMessages,
  ...sessionsMessages,
  ...timelineMessages,
} as const;
