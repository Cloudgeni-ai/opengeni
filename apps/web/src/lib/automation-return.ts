import { parseReturnTo, type ReturnToSearch } from "@opengeni/react/app/lib/return-to";

// The list is a Capabilities tab. Inside Automations, "from" is already the
// automation to duplicate, so keep the list's own parent in separate fields.
export type AutomationReturnSearch = {
  capabilitiesFrom?: string;
  capabilitiesFromLabel?: string;
};

export function automationListReturn(search: Record<string, unknown>): ReturnToSearch {
  return parseReturnTo({
    from: search.capabilitiesFrom,
    fromLabel: search.capabilitiesFromLabel,
  });
}

export function automationPageReturn(search: Record<string, unknown>): AutomationReturnSearch {
  const parent =
    search.capabilitiesFrom === undefined ? parseReturnTo(search) : automationListReturn(search);
  return parent.from && parent.fromLabel
    ? { capabilitiesFrom: parent.from, capabilitiesFromLabel: parent.fromLabel }
    : {};
}
