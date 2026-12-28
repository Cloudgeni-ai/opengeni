import { useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { ConnectionCatalog } from "@opengeni/react/connect";
import { CapabilityCatalogItem } from "@opengeni/contracts";
import "@opengeni/react/connect.css";
import {
  CapabilityDetailSheet,
  DetailBody,
} from "@opengeni/react/app/components/capabilities/capability-detail-sheet";
import { CatalogItemPage } from "../src/components/capabilities/catalog-item-page";
import "../src/styles.css";

function Fixture() {
  const params = new URLSearchParams(window.location.search);
  const long = params.has("long");
  const [open, setOpen] = useState(false);
  const opener = useRef<HTMLElement | null>(null);
  if (params.has("onepassword")) {
    const common = {
      workspaceId: "ws",
      item: CapabilityCatalogItem.parse({
        id: "api:1password",
        kind: "api",
        source: "built_in",
        name: "1Password",
        description:
          "Connect a 1Password service account so its vaults appear as read-only or read-write secret vaults.",
        surfaceType: "first_party_onepassword",
        providerDomain: "1password.com",
        runtime: { available: true },
      }),
      health: { state: "none" } as const,
      logoSrc: null,
      busy: false,
      errorMessage: null,
      canManageSocial: false,
      onAction: () => {},
    };
    return (
      <main className="mx-auto max-w-5xl p-6 sm:p-12">
        {params.has("chat") ? (
          <DetailBody {...common} inline setupOnly />
        ) : (
          <CatalogItemPage
            {...common}
            socialConnections={[]}
            canManageSkills={false}
            onBack={() => {}}
          />
        )}
      </main>
    );
  }
  return (
    <main className="mx-auto max-w-5xl p-6 sm:p-12">
      <h1 className="mb-2 text-xl font-semibold">Capabilities</h1>
      <p className="mb-8 text-sm text-fg-muted">
        Connect your favorite tools and extend Opengeni’s capabilities.
      </p>
      <ConnectionCatalog
        services={[
          {
            id: "drive",
            name: "Google Drive",
            options: [
              {
                id: "drive",
                name: "Google Drive",
                description:
                  "Browse selected folders and Shared Drives for read-only knowledge sync.",
                status: "Connected",
                connected: true,
                state: "added",
                onOpen: () => {
                  opener.current = document.activeElement as HTMLElement;
                  setOpen(true);
                },
              },
            ],
          },
        ]}
      />
      <CapabilityDetailSheet
        open={open}
        onOpenChange={setOpen}
        restoreFocusRef={opener}
        item={CapabilityCatalogItem.parse({
          id: "plugin:source-package",
          kind: "plugin",
          source: "manual",
          name: "Source Package",
          description: "Reviewed tools for your workspace. ".repeat(long ? 100 : 1),
          category: "developer-tools",
          enabled: true,
          runtime: { available: true, notes: null },
          lifecycle: {
            status: "installed",
            readiness: "ready",
            detail: "installed",
            managedBy: "workspace",
          },
          actions: ["configure", "update", "uninstall", "inspect"],
        })}
        health={{ state: "none" }}
        logoSrc={null}
        busy={false}
        errorMessage={null}
        onAction={() => {}}
      />
    </main>
  );
}

createRoot(document.getElementById("root")!).render(<Fixture />);
