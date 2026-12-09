import { parseArgs } from "node:util";
import { dbSearchPath, getSettings } from "@opengeni/config";
import { SubscriptionPlanCatalog } from "@opengeni/contracts";
import { createDb } from "@opengeni/db";
import { sql } from "drizzle-orm";

const { values } = parseArgs({
  args: process.argv.slice(2),
  strict: true,
  options: {
    file: { type: "string" },
    operator: { type: "string" },
    reason: { type: "string" },
    show: { type: "boolean" },
    "seat-exempt-domains": { type: "string" },
    "seat-exempt-domains-history": { type: "boolean" },
    revision: { type: "string" },
  },
});
const modes = [
  values.file,
  values.show,
  values["seat-exempt-domains"],
  values["seat-exempt-domains-history"],
].filter((mode) => mode !== undefined && mode !== false);
if (modes.length !== 1)
  throw new Error(
    "Use --show, --file <catalog.json> --operator <name> --reason <reason>, --seat-exempt-domains <a.com,b.com|none> --revision <current revision, 0 for none> --operator <name> --reason <reason>, or --seat-exempt-domains-history",
  );
const url = process.env.OPENGENI_MIGRATIONS_DATABASE_URL ?? process.env.OPENGENI_DATABASE_ADMIN_URL;
if (!url) throw new Error("Set OPENGENI_MIGRATIONS_DATABASE_URL or OPENGENI_DATABASE_ADMIN_URL");
const searchPath = dbSearchPath(getSettings());
const client = createDb(url, { max: 1, ...(searchPath ? { searchPath } : {}) });
try {
  if (values.show) {
    const rows = await client.db.execute(
      sql`select revision, catalog, operator, reason, changed_at from opengeni_private.subscription_plan_catalog_revisions order by revision desc limit 1`,
    );
    console.log(JSON.stringify(rows[0], null, 2));
  } else if (values["seat-exempt-domains-history"]) {
    const rows = await client.db.execute(
      sql`select revision, domains, operator, reason, database_role, changed_at
        from opengeni_private.seat_exempt_email_domain_revisions
        where data_schema = session_tenancy_fence_target_schema()::regnamespace::text
        order by revision desc limit 100`,
    );
    console.log(JSON.stringify(rows, null, 2));
  } else if (values["seat-exempt-domains"] !== undefined) {
    // Owner-only, revision-fenced (0 before the first write). "none" clears
    // the list. The database normalizes and validates the domains, the
    // operator and the reason (6-1000 bytes).
    if (
      !values.operator?.trim() ||
      !values.reason ||
      !values.revision ||
      !/^\d+$/.test(values.revision)
    )
      throw new Error(
        "Provide --operator, --reason, and --revision <current revision, 0 for none>",
      );
    const requested = values["seat-exempt-domains"].trim();
    const domains =
      requested === "none"
        ? []
        : requested
            .split(",")
            .map((domain) => domain.trim())
            .filter(Boolean);
    if (requested !== "none" && domains.length === 0)
      throw new Error('--seat-exempt-domains needs at least one domain, or "none" to clear');
    const [row] = await client.db.execute(
      sql`select opengeni_private.set_seat_exempt_email_domains(
        ${`{${domains.map((domain) => JSON.stringify(domain)).join(",")}}`}::text[],
        ${`operator:${values.operator.trim()}`}, ${values.reason.trim()}, ${values.revision}::bigint) as setting`,
    );
    console.log(JSON.stringify(row?.setting, null, 2));
  } else {
    const catalog = SubscriptionPlanCatalog.parse(await Bun.file(values.file!).json());
    if (!values.operator?.trim() || !values.reason || values.reason.trim().length < 6)
      throw new Error("Provide --operator and --reason (at least six characters)");
    const [row] = await client.db.execute(
      sql`select set_subscription_plan_catalog(${JSON.stringify(catalog)}::jsonb, ${values.operator.trim()}, ${values.reason.trim()}) as revision`,
    );
    console.log(JSON.stringify({ applied: true, revision: row?.revision }));
  }
} finally {
  await client.close();
}
