import { expect, test } from "bun:test";
import type { AttemptToolCatalog, AttemptToolCatalogEntry } from "@opengeni/contracts";
import {
  catalogForReferences,
  catalogToolResolutionMessage,
  resolveCatalogTool,
} from "../src/index";

function entry(
  serverId: string,
  toolName: string,
  codemodePath: [string, string],
  modelName: string,
): AttemptToolCatalogEntry {
  return {
    identity: { serverId, toolName },
    modelName,
    codemodePath,
    inputSchema: { type: "object", properties: {} },
    source: "mcp",
    approval: "none",
  };
}

const account = `account-${"c".repeat(64)}`;
const catalog = {
  entries: [
    entry(
      account,
      "orders.get-line-item",
      ["orders_cccccc", "orders_get_line_item"],
      "orders_cccccc__orders_get_line_item",
    ),
    entry(
      account,
      "orders_swap_item",
      ["orders_cccccc", "orders_swap_item"],
      "orders_cccccc__orders_swap_item",
    ),
    entry("mail", "send_message", ["mail", "send_message"], "mail__send_message"),
    entry("chat", "send_message", ["chat", "send_message"], "chat__send_message"),
  ],
};
const path = (reference: string, allowPlainName?: boolean) => {
  const resolution = resolveCatalogTool(
    catalog,
    reference,
    allowPlainName === undefined ? {} : { allowPlainName },
  );
  return "entry" in resolution ? resolution.entry.codemodePath.join(".") : resolution;
};

test("a Codemode tool resolves by its path, model name, server and tool, or own name", () => {
  for (const reference of [
    "orders_cccccc.orders_swap_item",
    "orders_cccccc__orders_swap_item",
    "orders_swap_item",
    `${account}.orders_swap_item`,
  ]) {
    expect(path(reference)).toBe("orders_cccccc.orders_swap_item");
  }
  // The published name, with its own punctuation, under the namespace or alone.
  expect(path("orders_cccccc.orders.get-line-item")).toBe("orders_cccccc.orders_get_line_item");
  expect(path("orders.get-line-item")).toBe("orders_cccccc.orders_get_line_item");
  expect(path("mail.send_message")).toBe("mail.send_message");
  expect(path("mail__send_message")).toBe("mail.send_message");
});

test("a plain name two tools share is ambiguous and lists their paths", () => {
  const resolution = resolveCatalogTool(catalog, "send_message");
  expect(resolution).toEqual({
    error: "ambiguous",
    reference: "send_message",
    candidates: ["chat.send_message", "mail.send_message"],
  });
  if ("entry" in resolution) throw new Error("expected an ambiguity");
  expect(catalogToolResolutionMessage(resolution)).toBe(
    "Ambiguous tool: send_message matches chat.send_message, mail.send_message. Use one of these paths.",
  );
});

test("an unknown name suggests the closest tools", () => {
  const resolution = resolveCatalogTool(catalog, "orders.swap");
  if ("entry" in resolution) throw new Error("expected a miss");
  expect(resolution.candidates[0]).toBe("orders_cccccc.orders_swap_item");
  expect(catalogToolResolutionMessage(resolution)).toStartWith(
    "Unknown Codemode tool: orders.swap. Closest: orders_cccccc.orders_swap_item",
  );
});

test("a call never resolves a plain name: it names the tool's server and is told the path", () => {
  // A plain name does not say which account; in a later turn it could mean another one's tool.
  expect(path("orders_cccccc.orders_swap_item", false)).toBe("orders_cccccc.orders_swap_item");
  expect(path("orders_cccccc__orders_swap_item", false)).toBe("orders_cccccc.orders_swap_item");
  const plain = resolveCatalogTool(catalog, "orders_swap_item", { allowPlainName: false });
  expect(plain).toEqual({
    error: "needs_path",
    reference: "orders_swap_item",
    candidates: ["orders_cccccc.orders_swap_item"],
  });
  if ("entry" in plain) throw new Error("expected a refusal");
  expect(catalogToolResolutionMessage(plain)).toBe(
    "Call a tool by its path, not its own name alone: orders_cccccc.orders_swap_item.",
  );
  expect(path("other.orders_swap_item", false)).toMatchObject({ error: "unknown" });
});

test("a first-party tool's hidden alias (its former name) resolves to the current tool", () => {
  for (const reference of ["opengeni.site_data_query", "opengeni__site_data_query"]) {
    expect(firstPartyPath(reference)).toBe("opengeni.app_data_query");
    expect(firstPartyPath(reference, false)).toBe("opengeni.app_data_query");
  }
  // Another server's own tool of that name is still that tool.
  expect(firstPartyPath("other.site_data_query")).toBe("other.site_data_query");
});

const firstParty = {
  entries: [
    entry("opengeni", "app_data_query", ["opengeni", "app_data_query"], "opengeni__app_data_query"),
    entry("other", "site_data_query", ["other", "site_data_query"], "other__site_data_query"),
  ],
};

function firstPartyPath(reference: string, allowPlainName?: boolean) {
  const resolution = resolveCatalogTool(
    firstParty,
    reference,
    allowPlainName === undefined ? {} : { allowPlainName },
  );
  return "entry" in resolution ? resolution.entry.codemodePath.join(".") : resolution;
}

test("the part of a catalog for some references resolves each as the whole one does", () => {
  const whole = {
    version: 1,
    digest: "d".repeat(64),
    entries: [
      ...catalog.entries,
      ...firstParty.entries,
      // Names that match one entry by its path and another by its own name.
      entry("odd", "mail.send_message", ["odd", "mail_send_message"], "odd__mail_send_message"),
      // Another server's own tool, named like a former name of ours.
      entry("odd", "opengeni__site_data_query", ["odd", "former"], "odd__former"),
      entry("nested", "tool", ["nested", "tool"], "chat__send"),
      entry("chat", "send", ["chat", "send"], "chat__send_2"),
    ],
  } as unknown as AttemptToolCatalog;
  const references = [
    ...whole.entries.flatMap(({ identity, modelName, codemodePath }) => [
      codemodePath.join("."),
      modelName,
      `${identity.serverId}.${identity.toolName}`,
      `${identity.serverId}__${identity.toolName}`,
      `${codemodePath[0]}.${identity.toolName}`,
      identity.toolName,
      codemodePath[1]!,
    ]),
    "opengeni.site_data_query",
    "opengeni__site_data_query",
    "site_data_query",
    "orders.swap",
    "nothing",
    "",
  ];
  const sizes = new Set<number>();
  const agrees = (asked: string[]) => {
    const part = catalogForReferences(whole, asked);
    sizes.add(part.entries.length);
    expect(part.digest).toBe(whole.digest);
    for (const reference of asked) {
      for (const allowPlainName of [true, false]) {
        expect(resolveCatalogTool(part, reference, { allowPlainName })).toEqual(
          resolveCatalogTool(whole, reference, { allowPlainName }),
        );
      }
    }
  };
  for (const first of references) {
    agrees([first]);
    for (const second of references) agrees([first, second]);
  }
  expect(Math.min(...sizes)).toBe(1);
  expect(catalogForReferences(whole, ["mail.send_message"]).entries).toEqual([
    whole.entries[2]!,
    whole.entries[6]!,
  ]);
  // Nothing asked, a miss and a former name need the whole catalog.
  for (const asked of [[], ["nothing"], ["mail.send_message", "nothing"]]) {
    expect(catalogForReferences(whole, asked)).toBe(whole);
  }
  expect(catalogForReferences(whole, ["opengeni.site_data_query"])).toBe(whole);
});
