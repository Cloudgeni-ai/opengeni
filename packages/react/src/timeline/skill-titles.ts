import { createContext, useContext } from "react";

/* ----------------------------------------------------------------------------
   Skill titles

   The titles of the skills the timeline has read (`knownSkillTitles` over its
   items). Skill rows whose own result carries no title, such as a reference
   read or a running or failed read, show the skill's title instead of its
   folder name, so one skill never reads as two.
   -------------------------------------------------------------------------- */

const NO_SKILL_TITLES: ReadonlyMap<string, string> = new Map();

const TimelineSkillTitlesContext = createContext<ReadonlyMap<string, string>>(NO_SKILL_TITLES);

export const TimelineSkillTitlesProvider = TimelineSkillTitlesContext.Provider;

export function useTimelineSkillTitles(): ReadonlyMap<string, string> {
  return useContext(TimelineSkillTitlesContext);
}
