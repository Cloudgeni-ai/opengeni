import { MCP_DESTINATION_CONNECTION_ERRORS } from "@opengeni/contracts";
import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";

import {
  capabilityDescription,
  catalogConnectAccess,
  isCommunityCapability,
  personalOnlyCapability,
} from "./capability-copy";
import { ORGANIZATION_SKILL_UPDATE_NOTICE } from "@opengeni/react/app/lib/organization-skill-updates";
import { SkillSourcePage } from "./skill-source-page";
import { CatalogItemPage } from "./catalog-item-page";
import { nativeCatalogItemNotice } from "@opengeni/react/app/components/capabilities/native-connect-readiness";
import { IntegrationPage } from "./integration-page";
import type { IntegrationViewModel } from "@opengeni/react/app/components/capabilities/integration-view-model";
import { ProviderPage } from "./provider-page";
import type {
  CapabilityCatalogItem,
  ConnectionMetadata,
  SocialConnection,
} from "@opengeni/react/app/types";

beforeAll(() => {
  GlobalRegistrator.register();
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
});

afterAll(() => {
  GlobalRegistrator.unregister();
});

async function render(node: ReactNode) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => root.render(node));
  return {
    container,
    unmount: async () => {
      await act(async () => root.unmount());
      container.remove();
    },
  };
}

/** The page's text outside collapsed disclosures (Technical details). */
function visibleText(container: HTMLElement): string {
  const copy = container.cloneNode(true) as HTMLElement;
  for (const node of copy.querySelectorAll("[data-slot=disclosure]")) {
    const trigger = node.querySelector("[aria-expanded]");
    if (trigger?.getAttribute("aria-expanded") === "false") {
      trigger.remove();
      node.textContent = "Technical details";
    }
  }
  return copy.textContent ?? "";
}

function buttons(container: HTMLElement, label: string) {
  return Array.from(container.querySelectorAll("button")).filter(
    (button) => button.textContent?.trim() === label,
  );
}

function model(overrides: Partial<IntegrationViewModel> = {}): IntegrationViewModel {
  return {
    id: "outlook-mail",
    name: "Outlook Mail",
    description: "Read, send, and organize mail in a connected Outlook mailbox.",
    mark: { monogram: "O" },
    chip: { label: "Not connected", tone: "idle" },
    connection: [],
    options: [],
    footer: { kind: "setup", onSetup: () => {} },
    ...overrides,
  };
}

function item(overrides: Partial<CapabilityCatalogItem> = {}): CapabilityCatalogItem {
  return {
    id: "mcp:gmail",
    kind: "mcp",
    source: "registry",
    name: "Gmail",
    description: "Search and read Gmail through Opengeni's reviewed Gmail bridge.",
    category: "communication",
    tags: ["mcp", "oauth2"],
    homepageUrl: "https://developers.google.com/gmail",
    endpointUrl: "https://gmailmcp.googleapis.com/mcp/v1",
    installUrl: null,
    providerDomain: "gmailmcp.googleapis.com",
    surfaceType: "mcp",
    mcpUrl: "https://gmailmcp.googleapis.com/mcp/v1",
    authKind: "oauth2",
    runtime: { available: true },
    actions: ["connect"],
    enabled: false,
    connectionRef: null,
    stale: false,
    metadata: { curation: { curated: true, featured: true, official: true } },
    ...overrides,
  } as unknown as CapabilityCatalogItem;
}

describe("capability copy", () => {
  test("Gmail and Slack's hosted connection are personal-only", () => {
    expect(personalOnlyCapability(item())).toBe(true);
    expect(
      personalOnlyCapability(item({ mcpUrl: "https://mcp.slack.com/mcp", endpointUrl: null })),
    ).toBe(true);
    expect(personalOnlyCapability(item({ mcpUrl: "https://mcp.linear.app/mcp" }))).toBe(false);
  });

  test("names the outcome instead of the backend bridge", () => {
    expect(capabilityDescription(item())).toBe(
      "Search, read, draft, and send email from your Gmail.",
    );
  });

  test("labels uncurated registry entries as community", () => {
    expect(isCommunityCapability(item())).toBe(false);
    expect(isCommunityCapability(item({ metadata: {} }))).toBe(true);
  });
});

describe("IntegrationPage", () => {
  test("the setup action names the product and runs the adapter's setup", async () => {
    const onSetup = mock(() => {});
    const view = await render(
      <IntegrationPage model={model({ footer: { kind: "setup", onSetup } })} onBack={() => {}} />,
    );
    const connect = buttons(view.container, "Connect Outlook Mail");
    expect(connect).toHaveLength(1);
    await act(async () => connect[0]!.click());
    expect(onSetup).toHaveBeenCalledTimes(1);
    expect(view.container.textContent).toContain("Built by Opengeni");
    await view.unmount();
  });

  test("a connected integration keeps Disconnect behind the ⋯ menu and has a back link", async () => {
    const onBack = mock(() => {});
    const view = await render(
      <IntegrationPage
        model={model({
          chip: { label: "Connected", tone: "ok" },
          footer: { kind: "connected", onReconnect: () => {}, onDisconnect: () => {} },
        })}
        onBack={onBack}
      />,
    );
    expect(buttons(view.container, "Disconnect")).toHaveLength(0);
    expect(
      view.container.querySelector('button[aria-label="More actions for Outlook Mail"]'),
    ).not.toBeNull();
    // Healthy: no Connected badge in the header.
    expect(
      view.container.querySelector("[data-slot=detail-page-header]")?.textContent,
    ).not.toContain("Connected");
    await act(async () => buttons(view.container, "Capabilities")[0]!.click());
    expect(onBack).toHaveBeenCalledTimes(1);
    await view.unmount();
  });

  test("tool names sit behind a collapsed Technical details", async () => {
    const view = await render(
      <IntegrationPage
        model={model({ tools: { tools: ["mail_send", "mail_list"] } })}
        onBack={() => {}}
      />,
    );
    expect(view.container.textContent).toContain("Technical details");
    expect(visibleText(view.container)).not.toContain("mail_send");
    await view.unmount();
  });
});

describe("IntegrationPage sections", () => {
  test("GitHub's two identities each show what they mean, their state, and one action", async () => {
    const connect = mock(() => {});
    const view = await render(
      <IntegrationPage
        model={model({
          id: "github",
          name: "GitHub",
          description: "Work on repositories, issues, and pull requests.",
          footer: { kind: "actions" },
          sections: [
            {
              id: "github-personal",
              title: "Your GitHub",
              description:
                "Work appears under your name. Only in chats you start, on repos you choose.",
              action: { label: "Connect", onClick: connect, primary: true },
            },
            {
              id: "github-app",
              title: "Opengeni app",
              description: "Work appears as the Opengeni bot, shared with the workspace.",
              status: "Installed on Cloudgeni-ai",
              note: "A workspace admin manages the Opengeni app.",
            },
          ],
        })}
        onBack={() => {}}
      />,
    );
    const text = view.container.textContent ?? "";
    expect(text).toContain("Your GitHub");
    expect(text).toContain("Work appears under your name.");
    expect(text).toContain("Opengeni app");
    expect(text).toContain("Installed on Cloudgeni-ai");
    expect(text).toContain("A workspace admin manages the Opengeni app.");
    expect(text.indexOf("Your GitHub")).toBeLessThan(text.indexOf("Opengeni app"));
    const actions = view.container.querySelectorAll("[data-integration-section-action]");
    expect(actions).toHaveLength(1);
    expect(actions[0]!.getAttribute("data-integration-section-action")).toBe("github-personal");
    await act(async () => (actions[0] as HTMLButtonElement).click());
    expect(connect).toHaveBeenCalledTimes(1);
    await view.unmount();
  });

  test("an installation that needs attention names the problem and its one fix", async () => {
    const reinstall = mock(() => {});
    const view = await render(
      <IntegrationPage
        model={model({
          id: "github",
          name: "GitHub",
          footer: { kind: "actions" },
          sections: [
            {
              id: "github-app",
              title: "Opengeni app",
              description: "Work appears as the Opengeni bot, shared with the workspace.",
              rows: [
                {
                  id: "acme",
                  title: "acme",
                  meta: "Organization · 60 repositories",
                  action: { label: "Change repositories", onClick: () => {} },
                  menu: [{ label: "Remove", onClick: () => {}, destructive: true }],
                },
                {
                  id: "octocat",
                  title: "octocat",
                  meta: "Personal account · 3 repositories",
                  attention: {
                    label: "Uninstalled on GitHub",
                    detail: "The Opengeni app was removed from octocat on GitHub.",
                  },
                  action: {
                    label: "Reinstall",
                    ariaLabel: "Reinstall: octocat",
                    onClick: reinstall,
                    primary: true,
                  },
                  menu: [{ label: "Remove", onClick: () => {}, destructive: true }],
                },
              ],
            },
          ],
        })}
        onBack={() => {}}
      />,
    );
    const healthy = view.container.querySelector('[data-integration-row="acme"]')!;
    expect(healthy.hasAttribute("data-attention")).toBe(false);
    expect(healthy.textContent).toContain("Organization · 60 repositories");
    const broken = view.container.querySelector('[data-integration-row="octocat"]')!;
    expect(broken.hasAttribute("data-attention")).toBe(true);
    expect(broken.textContent).toContain("Uninstalled on GitHub");
    // The problem replaces the meta line.
    expect(broken.textContent).toContain("The Opengeni app was removed from octocat on GitHub.");
    expect(broken.textContent).not.toContain("3 repositories");
    expect(broken.querySelector('[aria-label="More actions for octocat"]')).not.toBeNull();
    await act(async () =>
      broken.querySelector<HTMLButtonElement>('[aria-label="Reinstall: octocat"]')!.click(),
    );
    expect(reinstall).toHaveBeenCalledTimes(1);
    await view.unmount();
  });

  test("approvals sit before a long repository list, which folds behind its count", async () => {
    const change = mock((_row: string, _column: string, _value: string) => {});
    const all = mock((_column: string, _value: string) => {});
    const repositories = Array.from({ length: 62 }, (_, index) => ({
      name: index === 61 ? "acme/billing-web" : `acme/repo-${index}`,
      meta: "private",
    }));
    const view = await render(
      <IntegrationPage
        model={model({
          id: "github",
          name: "GitHub",
          footer: { kind: "actions" },
          policies: {
            title: "Approvals",
            columns: [
              { id: "app", label: "Opengeni app" },
              { id: "personal", label: "Your GitHub" },
            ],
            rows: [
              { id: "routine", label: "Create and update work" },
              { id: "merge", label: "Merge pull requests" },
            ],
            choices: [
              { value: "allow", label: "Allow" },
              { value: "ask", label: "Ask first" },
            ],
            otherValueLabels: { mixed: "Mixed" },
            cell: (row, column) =>
              row === "merge" && column === "personal" ? undefined : { value: "allow" },
            onChange: change,
            all: { label: "All actions", cell: () => ({ value: "mixed" }), onChange: all },
            footnote: "Changes apply to new actions.",
          },
          access: {
            title: "Opengeni app repositories",
            items: repositories,
            collapsed: { summary: "62 repositories", searchLabel: "Search repositories" },
          },
        })}
        onBack={() => {}}
      />,
    );
    const text = visibleText(view.container);
    expect(text.indexOf("Approvals")).toBeLessThan(text.indexOf("Opengeni app repositories"));
    expect(text).toContain("Changes apply to new actions.");
    // Folded: the count and the first few names, not every repository.
    expect(view.container.textContent).toContain("62 repositories");
    expect(view.container.textContent).toContain(
      "acme/repo-0, acme/repo-1, acme/repo-2 and 59 more",
    );
    const folded = view.container.querySelector('[data-integration-access-item="acme/repo-40"]');
    expect(folded?.closest('[data-state="closed"]') ? "folded" : "shown").toBe("folded");

    const select = (label: string) =>
      view.container.querySelector<HTMLSelectElement>(`select[aria-label="${label}"]`);
    // A missing cell renders nothing; a value outside the choices shows as a disabled option.
    expect(select("Merge pull requests: Your GitHub")).toBeNull();
    const allApp = select("All actions: Opengeni app")!;
    expect(allApp.value).toBe("mixed");
    expect(allApp.querySelector<HTMLOptionElement>('option[value="mixed"]')!.disabled).toBe(true);
    expect(allApp.querySelector('option[value="mixed"]')!.textContent).toBe("Mixed");
    await act(async () => {
      allApp.value = "ask";
      allApp.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(all).toHaveBeenCalledWith("app", "ask");
    const routine = select("Create and update work: Your GitHub")!;
    await act(async () => {
      routine.value = "ask";
      routine.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(change).toHaveBeenCalledWith("routine", "personal", "ask");

    // Opened, the list searches by name.
    const trigger = [...view.container.querySelectorAll("[aria-expanded]")].find((node) =>
      node.textContent?.includes("62 repositories"),
    ) as HTMLElement;
    await act(async () => trigger.click());
    const search = view.container.querySelector<HTMLInputElement>(
      'input[aria-label="Search repositories"]',
    )!;
    expect(view.container.querySelectorAll("[data-integration-access-item]").length).toBe(62);
    await act(async () => {
      // happy-dom's input event does not reach React's change tracking.
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        search,
        "billing",
      );
      const propsKey = Object.keys(search).find((key) => key.startsWith("__reactProps$"))!;
      (
        search as unknown as Record<
          string,
          { onChange: (event: { target: HTMLInputElement }) => void }
        >
      )[propsKey]!.onChange({ target: search });
    });
    expect(
      [...view.container.querySelectorAll("[data-integration-access-item]")].map((node) =>
        node.getAttribute("data-integration-access-item"),
      ),
    ).toEqual(["acme/billing-web"]);
    await view.unmount();
  });
});

describe("CatalogItemPage", () => {
  const common = {
    workspaceId: "ws",
    health: { state: "none" } as const,
    logoSrc: null,
    busy: false,
    errorMessage: null,
    socialConnections: [],
    canManageSocial: true,
    canManageSkills: true,
    canTurnOnOrOff: true,
    onBack: () => {},
  };

  test("MCP detail pages display their authorized connected-account inventory", async () => {
    const view = await render(
      <CatalogItemPage
        {...common}
        item={item()}
        onAction={() => {}}
        connectionAccounts={{ connections: [] }}
      />,
    );
    expect(visibleText(view.container)).toContain("Connected accounts");
    expect(visibleText(view.container)).toContain("No accounts connected to this connector");
    await view.unmount();
  });

  test("an unavailable native deep link has no connect action and offers retry after a failed check", async () => {
    const connect = mock(() => {});
    const retry = mock(() => {});
    const view = await render(
      <CatalogItemPage
        {...common}
        item={item()}
        onAction={() => {}}
        onConnectAccount={connect}
        setupUnavailable={{
          tone: "failed",
          title: "Couldn't check connection availability",
          action: { label: "Retry", onClick: retry },
        }}
      />,
    );
    expect(buttons(view.container, "Connect Gmail")).toHaveLength(0);
    expect(visibleText(view.container)).not.toContain("Not connected");
    await act(async () => buttons(view.container, "Retry")[0]!.click());
    expect(retry).toHaveBeenCalledTimes(1);
    expect(connect).toHaveBeenCalledTimes(0);
    await view.unmount();
  });

  test("a Skill of the organization offers Update only to someone who may update it", async () => {
    const skill = (belongsToOrganization: boolean) =>
      item({
        kind: "skill",
        id: "skill:style",
        name: "Style",
        enabled: true,
        mcpUrl: null,
        endpointUrl: null,
        metadata: {
          updateAvailable: true,
          installedSkill: {
            installationVersion: 1,
            ...(belongsToOrganization ? { belongsToOrganization } : {}),
          },
        },
      });
    for (const [organization, allowed, offered] of [
      [true, false, false],
      [true, true, true],
      [false, false, true],
    ] as const) {
      const view = await render(
        <CatalogItemPage
          {...common}
          canUpdateOrganizationSkills={allowed}
          item={skill(organization)}
          onAction={() => {}}
        />,
      );
      expect(buttons(view.container, "Update skill")).toHaveLength(offered ? 1 : 0);
      const text = visibleText(view.container);
      if (offered) expect(text).not.toContain(ORGANIZATION_SKILL_UPDATE_NOTICE);
      else expect(text).toContain(ORGANIZATION_SKILL_UPDATE_NOTICE);
      await view.unmount();
    }
  });

  test("a new version from the source offers Update only to someone who may update it", async () => {
    const preview = {
      source: "github" as const,
      sourceUrl: "https://github.com/acme/skills/tree/main/style",
      repositoryUrl: "https://github.com/acme/skills",
      owner: "acme",
      repository: "skills",
      sourcePath: "style",
      sourceCommit: "a".repeat(40),
      name: "style",
      description: "Style",
      contentSha256: "b".repeat(64),
      totalBytes: 5,
      files: [{ path: "SKILL.md", byteSize: 5, contentSha256: "b".repeat(64) }],
      warnings: [],
      installed: true,
      installationVersion: 1,
      belongsToOrganization: true,
    };
    for (const updateLocked of [true, false]) {
      const view = await render(
        <SkillSourcePage
          url={preview.sourceUrl}
          preview={preview}
          loading={false}
          installing={false}
          error={null}
          validationError={null}
          canManage
          updateLocked={updateLocked}
          onInstall={() => {}}
          onRetry={() => {}}
          onBack={() => {}}
        />,
      );
      expect(buttons(view.container, "Update skill")).toHaveLength(updateLocked ? 0 : 1);
      expect(visibleText(view.container).includes(ORGANIZATION_SKILL_UPDATE_NOTICE)).toBe(
        updateLocked,
      );
      await view.unmount();
    }
  });

  test("existing social history stays manageable while unavailable provider authorization is withheld", async () => {
    for (const provider of ["x", "reddit"] as const) {
      for (const status of ["connected", "needs_reauth", "disabled"] as const) {
        const account: SocialConnection = {
          id: "00000000-0000-4000-8000-000000000001",
          accountId: "00000000-0000-4000-8000-000000000002",
          workspaceId: "00000000-0000-4000-8000-000000000003",
          provider,
          status,
          ownership: "workspace",
          accountHandle: "existing-account",
          accountName: "Existing account",
          externalAccountId: null,
          scopes: [],
          credentialRef: null,
          tokenMetadata: {},
          metadata: {},
          createdAt: "2026-10-03T00:00:00.000Z",
          updatedAt: "2026-10-03T00:00:00.000Z",
        };
        // The API catalog may project enabled=false despite an existing row.
        const social = item({
          kind: "api",
          mcpUrl: null,
          endpointUrl: null,
          id: `api:${provider}`,
          name: provider === "x" ? "X" : "Reddit",
          enabled: false,
          surfaceType: "provider_integration",
          metadata: { providerAdapter: "social", provider },
        });
        const onAction = mock(() => {});
        const view = await render(
          <CatalogItemPage
            {...common}
            item={social}
            socialConnections={[account]}
            onAction={onAction}
            setupUnavailable={nativeCatalogItemNotice(
              social,
              { status: "ready", providers: [] },
              () => {},
              { connections: [], socialConnections: [account] },
            )}
            socialSetupAvailable={false}
          />,
        );
        expect(visibleText(view.container)).toContain("Existing account");
        expect(buttons(view.container, "Add another account")).toHaveLength(0);
        expect(buttons(view.container, `Reconnect ${social.name}`)).toHaveLength(0);
        expect(buttons(view.container, `Connect ${social.name}`)).toHaveLength(0);
        if (status !== "disabled") {
          await act(async () => buttons(view.container, "Disconnect")[0]!.click());
          expect(onAction).toHaveBeenCalledWith({
            type: "disconnect_social",
            item: social,
            connectionId: account.id,
          });
        }
        await view.unmount();
      }
    }
  });

  test("available social authorization still opens the fresh account flow", async () => {
    const social = item({
      kind: "api",
      mcpUrl: null,
      endpointUrl: null,
      id: "api:reddit",
      name: "Reddit",
      surfaceType: "provider_integration",
      metadata: { providerAdapter: "social", provider: "reddit" },
    });
    const onAction = mock(() => {});
    const view = await render(
      <CatalogItemPage {...common} item={social} onAction={onAction} socialSetupAvailable />,
    );
    await act(async () => buttons(view.container, "Connect Reddit")[0]!.click());
    expect(onAction).toHaveBeenCalledWith({
      type: "social_oauth",
      item: social,
      provider: "reddit",
      ownership: "workspace",
    });
    await view.unmount();
  });

  test("a stock Figma direct link explains approved-client access without opening setup", async () => {
    const figma = item({
      source: "registry",
      name: "Figma",
      mcpUrl: "https://mcp.figma.com/mcp",
      endpointUrl: "https://mcp.figma.com/mcp",
      providerDomain: "figma.com",
    });
    const connect = mock(() => {});
    const view = await render(
      <CatalogItemPage
        {...common}
        item={figma}
        onAction={() => {}}
        onConnectAccount={connect}
        setupUnavailable={nativeCatalogItemNotice(
          figma,
          { status: "ready", providers: [] },
          () => {},
        )}
      />,
    );
    expect(buttons(view.container, "Connect Figma")).toHaveLength(0);
    expect(visibleText(view.container)).toContain("Figma requires an approved client");
    expect(visibleText(view.container)).not.toContain("Everyone in this workspace");
    expect(connect).toHaveBeenCalledTimes(0);
    await view.unmount();
  });

  test("available Fiken token setup does not offer unconfigured OAuth", async () => {
    const view = await render(
      <CatalogItemPage
        {...common}
        item={item({
          kind: "api",
          id: "api:fiken",
          name: "Fiken",
          surfaceType: "first_party_fiken",
          authKind: "api_key",
        })}
        onAction={() => {}}
        fikenSetup={{ tokenAvailable: true, oauthAvailable: false }}
      />,
    );
    expect(buttons(view.container, "Connect Fiken")).toHaveLength(0);
    expect(buttons(view.container, "Connect for workspace")).toHaveLength(1);
    expect(visibleText(view.container)).toContain("API token");
    await view.unmount();
  });

  test("a personal-only sign-in offers no ownership choice and opens the short connect step", async () => {
    const onConnectAccount = mock(() => {});
    const view = await render(
      <CatalogItemPage
        {...common}
        item={item()}
        onAction={() => {}}
        onConnectAccount={onConnectAccount}
      />,
    );
    const text = visibleText(view.container);
    expect(text).not.toContain("Everyone in this workspace");
    expect(text).toContain("By Google");
    expect(text).toContain("Each person connects their own account");
    expect(text).not.toContain("gmailmcp.googleapis.com");
    expect(text).not.toContain("oauth2");
    await act(async () => buttons(view.container, "Connect Gmail")[0]!.click());
    expect(onConnectAccount).toHaveBeenCalledTimes(1);
    await view.unmount();
  });

  test("a shared-capable API key connection asks who can use it", async () => {
    const view = await render(
      <CatalogItemPage
        {...common}
        item={item({
          id: "mcp:acme",
          name: "Acme",
          providerDomain: "acme.dev",
          mcpUrl: "https://mcp.acme.dev",
          endpointUrl: "https://mcp.acme.dev",
          authKind: "api_key",
          metadata: {},
        })}
        onAction={() => {}}
      />,
    );
    const text = view.container.textContent ?? "";
    expect(text).toContain("Who can use it?");
    expect(text).toContain("Everyone in this workspace");
    expect(text).toContain("Community");
    await view.unmount();
  });

  test("a member gets the admin setup page for a custom server that is not on yet", async () => {
    const custom = item({
      id: "mcp:team-tools",
      source: "manual",
      name: "Team tools",
      providerDomain: null,
      mcpUrl: "https://tools.example/mcp",
      endpointUrl: "https://tools.example/mcp",
      authKind: null,
      workspaceId: "ws",
      metadata: {},
    } as Partial<CapabilityCatalogItem>);
    const access = catalogConnectAccess(
      custom,
      { permissions: ["connections:read", "connections:write"] },
      "shared",
    );
    const onConnectAccount = mock(() => {});
    const view = await render(
      <CatalogItemPage
        {...common}
        item={custom}
        personalOnly={access.personalOnly}
        setupUnavailable={access.blocked ? { tone: "muted", ...access.blocked } : undefined}
        onAction={() => {}}
        onConnectAccount={onConnectAccount}
      />,
    );
    const text = visibleText(view.container);
    expect(text).not.toContain("Ask an admin to turn on Team tools");
    // The same page an admin gets: the member chooses who can use it when connecting.
    expect(text).toContain("You choose when you connect");
    await view.unmount();
  });

  test("in a Personal workspace a connection is only yours: no choice, and it says so", async () => {
    const acme = item({
      id: "mcp:acme",
      name: "Acme",
      providerDomain: "acme.dev",
      mcpUrl: "https://mcp.acme.dev",
      endpointUrl: "https://mcp.acme.dev",
      authKind: "api_key",
      metadata: {},
    });
    const personal = catalogConnectAccess(acme, { permissions: ["workspace:admin"] }, "personal");
    const view = await render(
      <CatalogItemPage
        {...common}
        workspaceId="personal-workspace"
        workspaces={[{ id: "personal-workspace", name: "Mia", kind: "personal" }]}
        personalOnly={personal.personalOnly}
        item={acme}
        onAction={() => {}}
      />,
    );
    const text = view.container.textContent ?? "";
    expect(text).not.toContain("Who can use it?");
    expect(text).not.toContain("Everyone in this workspace");
    expect(text).not.toContain("You choose when you connect");
    expect(text).toContain("Only you");
    await view.unmount();
  });

  test("an enabled connection disconnects from the ⋯ menu, never an inline button", async () => {
    const view = await render(
      <CatalogItemPage
        {...common}
        workspaceId=""
        item={item({ enabled: true, actions: ["disconnect"] })}
        onAction={() => {}}
      />,
    );
    expect(buttons(view.container, "Disconnect")).toHaveLength(0);
    expect(view.container.querySelector('button[aria-label="More actions for Gmail"]')).not.toBe(
      null,
    );
    expect(view.container.textContent).not.toContain("Manage this capability");
    await view.unmount();
  });

  test("workspace-enabled personal Slack does not request permissions for an unconnected viewer", async () => {
    const view = await render(
      <CatalogItemPage
        {...common}
        health={{ state: "attention", connection: null, reason: "not_connected" }}
        item={item({
          id: "mcp:slack",
          name: "Slack",
          providerDomain: "slack.com",
          mcpUrl: "https://mcp.slack.com/mcp",
          endpointUrl: "https://mcp.slack.com/mcp",
          enabled: true,
          connectionRef: {
            providerDomain: "slack.com",
            kind: "oauth2",
            subjectScope: "subject",
          },
        })}
        onAction={() => {}}
      />,
    );
    try {
      // Rendering a permissions reader here would also require an app client,
      // then report the saved connector as broken even though this user has
      // never connected an account.
      expect(view.container.querySelector('[aria-label="Tool permissions"]')).toBeNull();
      expect(view.container.textContent).not.toContain("Couldn't load tool permissions");
      expect(buttons(view.container, "Connect Slack")).toHaveLength(1);
      expect(view.container.textContent).toContain("Each person connects their own account.");
      expect(view.container.textContent).not.toContain("Your connection stopped working");
      expect(view.container.textContent).not.toContain("Needs attention");
    } finally {
      await view.unmount();
    }
  });

  test("a blocked connector explains the address problem instead of asking to sign in again", async () => {
    const blocked = {
      id: "blocked-account",
      workspaceId: "integration-tests",
      subjectId: "me",
      providerDomain: "gmailmcp.googleapis.com",
      kind: "oauth2",
      status: "error",
      lastError: MCP_DESTINATION_CONNECTION_ERRORS.blocked,
    } as ConnectionMetadata;
    const view = await render(
      <CatalogItemPage
        {...common}
        workspaceId=""
        item={item({ enabled: true })}
        health={{ state: "attention", reason: "failed", connection: blocked }}
        onAction={() => {}}
      />,
    );
    try {
      expect(view.container.textContent).toContain("Connector address unavailable");
      expect(view.container.textContent).toContain(MCP_DESTINATION_CONNECTION_ERRORS.blocked);
      expect(view.container.textContent).not.toContain("Sign in again to keep using");
    } finally {
      await view.unmount();
    }
  });

  test("a needing-attention page names its reason and offers exactly one repair", async () => {
    const gmailRef = {
      providerDomain: "gmailmcp.googleapis.com",
      kind: "oauth2",
      subjectScope: "subject" as const,
    };
    const account = {
      id: "own-gmail",
      accountId: "a",
      workspaceId: "integration-tests",
      subjectId: "me",
      authorityId: "authority-1",
      providerDomain: "gmailmcp.googleapis.com",
      kind: "oauth2",
      status: "active",
      turnedOnHere: false,
    } as unknown as ConnectionMetadata;
    const actions: unknown[] = [];
    const offHere = await render(
      <CatalogItemPage
        {...common}
        workspaceId=""
        health={{ state: "attention", connection: account, reason: "off_here" }}
        item={item({ enabled: true, connectionRef: gmailRef })}
        onAction={(action) => actions.push(action)}
      />,
    );
    try {
      expect(offHere.container.textContent).toContain("Off in this workspace");
      expect(buttons(offHere.container, "Turn on here")).toHaveLength(1);
      expect(buttons(offHere.container, "Reconnect")).toHaveLength(0);
      await act(async () => buttons(offHere.container, "Turn on here")[0]!.click());
      expect(actions).toMatchObject([{ type: "turn_on_here", connection: account }]);
    } finally {
      await offHere.unmount();
    }
    const signedOut = {
      ...account,
      status: "needs_reauth",
      turnedOnHere: true,
    } as ConnectionMetadata;
    const lapsed = await render(
      <CatalogItemPage
        {...common}
        workspaceId=""
        health={{ state: "attention", connection: signedOut, reason: "signed_out" }}
        item={item({ enabled: true, connectionRef: gmailRef })}
        onAction={(action) => actions.push(action)}
      />,
    );
    try {
      expect(lapsed.container.textContent).toContain("Signed out");
      expect(buttons(lapsed.container, "Reconnect")).toHaveLength(1);
      expect(buttons(lapsed.container, "Turn on here")).toHaveLength(0);
      await act(async () => buttons(lapsed.container, "Reconnect")[0]!.click());
      expect(actions[1]).toMatchObject({
        type: "reconnect_oauth",
        connectionId: "own-gmail",
        connectionWorkspaceId: "integration-tests",
      });
    } finally {
      await lapsed.unmount();
    }
  });
});

describe("ProviderPage", () => {
  test("lists each mode as an outcome row that opens its own page", async () => {
    const openBot = mock(() => {});
    const view = await render(
      <ProviderPage
        name="Slack"
        mark={null}
        description="Chat with Opengeni in Slack, or let it read and send messages as you."
        onBack={() => {}}
        modes={[
          {
            id: "bot",
            title: "Add Opengeni to Slack",
            description: "Everyone can mention or message Opengeni.",
            onOpen: openBot,
          },
          {
            id: "you",
            title: "Connect your own Slack",
            description: "Agents read and send messages as you.",
            status: "Connected",
            onOpen: () => {},
          },
        ]}
      />,
    );
    const row = Array.from(view.container.querySelectorAll("[data-row-action]")).find((node) =>
      node.textContent?.includes("Add Opengeni to Slack"),
    ) as HTMLElement | undefined;
    expect(row).toBeDefined();
    await act(async () => row!.click());
    expect(openBot).toHaveBeenCalledTimes(1);
    expect(view.container.textContent).toContain("Connected");
    await view.unmount();
  });
});
