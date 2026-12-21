import { expect, test } from "bun:test";
import type { CapabilityCatalogItem } from "@opengeni/react/app/types";
import { parseKnowledgeSearch } from "./knowledge-navigation";
import { externalSources } from "./external-knowledge";
import { catalogConnectHref } from "../get-started/guided-setups";

const v1 = "https://mcp.atlassian.com/v1/mcp/authv2";
const v2 = "https://mcp.atlassian.com/v2/mcp?tools=all";
const drive = "https://drivemcp.googleapis.com/mcp/v1";
function item(id: string, mcpUrl: string, enabled = false) {
  return { id, kind: "mcp", name: "Confluence", mcpUrl, enabled } as CapabilityCatalogItem;
}
function rows(...items: CapabilityCatalogItem[]) {
  return externalSources({
    items,
    nativeConnectCatalog: { status: "ready", providers: [] },
    accounts: [],
    connections: [],
    socialConnections: [],
    connectionsAccessDenied: false,
  });
}

test("external knowledge uses live catalog IDs, prefers current Atlassian and ignores namesakes", () => {
  const sources = rows(
    item("fake", "https://example.org"),
    item("old", v1),
    item("current", v2),
    item("files", drive, true),
  );
  expect(sources.map((row) => [row.name, row.item.id, row.status])).toEqual([
    ["Confluence", "current", "Not connected"],
    ["Google Drive", "files", "Connected"],
  ]);
  expect(
    rows(item("old", v1, true), item("current", v2)).map((row) => [row.item.id, row.status]),
  ).toEqual([["old", "Connected"]]);
  expect(rows(item("unconfigured", drive))).toEqual([]);
});

test("Capabilities can return to the external tab", () => {
  const url = new URL(
    catalogConnectHref("w", "files", {
      path: "/workspaces/w/state?view=external",
      label: "External knowledge",
    }),
    "https://app.test",
  );
  expect(url.pathname).toBe("/workspaces/w/plugins");
  expect(url.searchParams.get("open")).toBe("item:files");
  const from = new URL(url.searchParams.get("from")!, url);
  expect(parseKnowledgeSearch(Object.fromEntries(from.searchParams))).toEqual({ view: "external" });
});

test("denied connection reads keep their restricted status", () => {
  const connector = item("files", drive, true);
  connector.connectionRef = {
    kind: "oauth2",
    providerDomain: "drivemcp.googleapis.com",
    connectionId: "account",
  } as CapabilityCatalogItem["connectionRef"];
  const sources = externalSources({
    items: [connector],
    nativeConnectCatalog: { status: "ready", providers: [] },
    accounts: null,
    connections: null,
    socialConnections: [],
    connectionsAccessDenied: true,
  });
  expect(sources[0]?.status).toBe("Access restricted");
});
