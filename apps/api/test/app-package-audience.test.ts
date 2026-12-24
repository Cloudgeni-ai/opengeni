import { expect, test } from "bun:test";
import { APP_SYNC_SERVER_CODE_TOOL, type AppPackage } from "@opengeni/contracts";
import {
  packageServerReachesSharedAccounts,
  withInferredAudiences,
} from "../src/app-packages/audience";

function pkg(input: {
  collections: Array<{ name: string; accessMode: string; audience?: string }>;
  sqlAudience?: string;
  syncs?: AppPackage["syncs"];
}): AppPackage {
  return {
    data: { collections: input.collections },
    sql: {
      migrations: [],
      queries: [],
      ...(input.sqlAudience ? { audience: input.sqlAudience } : {}),
    },
    syncs: input.syncs ?? [],
  } as unknown as AppPackage;
}

function audiences(result: AppPackage) {
  return {
    collections: Object.fromEntries(
      result.data.collections.map((c) => [c.name, c.audience ?? null]),
    ),
    sql: result.sql.audience ?? null,
  };
}

const connected = { serverId: "crm", toolName: "list_contacts" };

/** A sync as an export writes it: a key, a schedule, and a table target's columns. */
function sync(fields: Record<string, unknown>): AppPackage["syncs"][number] {
  const target = fields.target as { table: string } | undefined;
  return {
    key: "id",
    schedule: { type: "interval", everySeconds: 3600 },
    ...fields,
    ...(target ? { target: { keyColumn: "id", columns: { name: "name" }, ...target } } : {}),
  };
}
const COLLECTIONS = [
  { name: "contacts", accessMode: "shared_read" },
  { name: "notes", accessMode: "shared" },
  { name: "mine", accessMode: "per_viewer" },
];

test("a legacy shared sync of a connected tool makes only its target members-only", () => {
  const result = withInferredAudiences(
    pkg({
      collections: COLLECTIONS,
      syncs: [
        sync({ name: "c", mode: "shared", collection: "contacts", tool: connected }),
        sync({ name: "t", mode: "shared", target: { table: "orders" }, tool: connected }),
        sync({ name: "p", mode: "personal", collection: "notes", tool: connected }),
      ],
    }),
    false,
  );
  expect(audiences(result)).toEqual({
    collections: { contacts: "members", notes: null, mine: null },
    sql: "members",
  });
});

test("a legacy sync of server code limits targets only when the code reaches shared accounts", () => {
  const input = pkg({
    collections: COLLECTIONS,
    syncs: [
      sync({ name: "s", mode: "shared", collection: "contacts", tool: APP_SYNC_SERVER_CODE_TOOL }),
      sync({
        name: "q",
        mode: "shared",
        target: { table: "orders" },
        tool: APP_SYNC_SERVER_CODE_TOOL,
      }),
    ],
  });
  // Plain code: its answers hold no shared-account data.
  expect(audiences(withInferredAudiences(input, false))).toEqual({
    collections: { contacts: null, notes: null, mine: null },
    sql: null,
  });
  // Code with tools or secrets: its syncs' targets only. A collection it
  // writes directly becomes members-only at its first write instead, so
  // one it never writes (a guest form) keeps its audience.
  expect(audiences(withInferredAudiences(input, true))).toEqual({
    collections: { contacts: "members", notes: null, mine: null },
    sql: "members",
  });
});

test("syncs are read as install reads them: shared by default, and one it can't read limits nothing", () => {
  const { mode: _mode, ...withoutMode } = sync({
    name: "c",
    mode: "shared",
    collection: "contacts",
    tool: connected,
  });
  const { key: _key, ...withoutKey } = sync({
    name: "n",
    mode: "shared",
    collection: "notes",
    tool: connected,
  });
  const result = withInferredAudiences(
    pkg({
      collections: COLLECTIONS,
      syncs: [
        // No mode: a shared sync, as install creates it.
        withoutMode,
        // No key: install can't read it and creates nothing, so nothing narrows.
        withoutKey,
        // A table target without a collection name fills the database.
        sync({ name: "t", target: { table: "orders" }, tool: connected }),
        // Not a definition at all.
        { name: "x", mode: "shared", collection: "mine", tool: "crm" },
      ],
    }),
    false,
  );
  expect(audiences(result)).toEqual({
    collections: { contacts: "members", notes: null, mine: null },
    sql: "members",
  });
});

test("a stated audience is never changed, in either direction", () => {
  const result = withInferredAudiences(
    pkg({
      collections: [
        { name: "contacts", accessMode: "shared_read", audience: "app" },
        { name: "notes", accessMode: "shared", audience: "members" },
      ],
      sqlAudience: "app",
      syncs: [
        sync({ name: "c", mode: "shared", collection: "contacts", tool: connected }),
        sync({ name: "t", mode: "shared", target: { table: "orders" }, tool: connected }),
      ],
    }),
    true,
  );
  expect(audiences(result)).toEqual({
    collections: { contacts: "app", notes: "members" },
    sql: "app",
  });
});

test("server code reaches shared accounts when it declares tools or secrets", () => {
  expect(packageServerReachesSharedAccounts(null)).toBe(false);
  expect(packageServerReachesSharedAccounts({ tools: [], secrets: [] })).toBe(false);
  expect(packageServerReachesSharedAccounts({ tools: [connected] })).toBe(true);
  expect(packageServerReachesSharedAccounts({ secrets: ["API_KEY"] })).toBe(true);
});
