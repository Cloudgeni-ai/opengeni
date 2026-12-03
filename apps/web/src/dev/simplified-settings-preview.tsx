import { Link } from "@tanstack/react-router";

import { interfaceListsOrganizationSection } from "@/components/rail/workspace-nav-data";
import { foldAdvancedSettings } from "@/components/settings/settings-advanced";
import { ORGANIZATION_SETTINGS_ITEMS } from "@/components/settings/organization-settings-pages";
import { SettingsShell } from "@/components/settings/settings-sidebar";
import { EntraSsoPreview } from "@/dev/entra-sso-preview";

/**
 * Local-only fixture: an owner's organization settings rail in the simplified
 * interface, built with the production filter and fold. `?sso=1` for an
 * organization offered single sign-on, `?sso=0` for one that isn't.
 */
export function SimplifiedSettingsPreview() {
  const singleSignOn = new URLSearchParams(window.location.search).get("sso") !== "0";
  const items = ORGANIZATION_SETTINGS_ITEMS.filter(
    (item) =>
      ["general", "people", "billing", "agents", "developer", "security"].includes(item.id) &&
      interfaceListsOrganizationSection(true, item.id, { singleSignOn }),
  ).map((item) => ({
    id: `organization:${item.id}`,
    label: item.label,
    icon: item.icon,
    link: <Link to="/dev/onboarding" />,
  }));
  const sections = foldAdvancedSettings([
    { id: "organization", label: "Organization", groups: [{ items }] },
  ]);
  const active = singleSignOn ? "organization:security" : "organization:general";
  return (
    <div className="h-screen">
      <SettingsShell
        label="Settings"
        back={{ link: <Link to="/dev/onboarding" />, label: "Back to sessions" }}
        home={<Link to="/dev/onboarding" />}
        sections={sections}
        activeId={active}
        currentPage={singleSignOn ? "Security & data" : "General"}
        page={{ title: singleSignOn ? "Security & data" : "General" }}
      >
        {singleSignOn ? <EntraSsoPreview /> : null}
      </SettingsShell>
    </div>
  );
}
