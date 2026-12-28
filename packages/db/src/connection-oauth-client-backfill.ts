/**
 * Binds every OAuth connection saved before `connections.oauth_client` existed
 * to the client it refreshes with, and drops the copies of configured client
 * secrets their credentials still hold (docs/remote-mcp-credentials.md,
 * "Which client a refresh uses").
 *
 * Run once after the release that added migration 1886 has fully rolled out,
 * with the API's settings (the credential encryption key and the configured
 * OAuth clients) and the migration owner's database URL:
 *
 *   OPENGENI_MIGRATIONS_DATABASE_URL=<migration owner URL> \
 *     bun run db:backfill-connection-oauth-clients            # counts only
 *   OPENGENI_MIGRATIONS_DATABASE_URL=<migration owner URL> \
 *     bun run db:backfill-connection-oauth-clients -- --apply
 *
 * It must not run while a release from before migration 1886 still serves
 * traffic: that release refreshes from the copied secrets this drops. Run it
 * again after the release that stopped writing the copy has rolled out, to
 * remove the copies written in between. Until it runs, refresh
 * decides an unbound row the same way (connection-oauth-client.ts), so it only
 * makes that decision durable and drops the copies; skipping it loses no
 * connection. It is idempotent: a rerun changes nothing.
 *
 * The credential is encrypted with an application key, so this runs in the
 * application rather than as a SQL migration. connections forces row-level
 * security on its owner too; each batch opens the owner-only posture window
 * (docs/force-rls-migration-backfills.md) for its own short transaction.
 */
import postgres from "postgres";
import {
  assertDatabaseUrl,
  environmentsEncryptionKeyBytes,
  getSettings,
  type Settings,
} from "@opengeni/config";
import { databaseBootConnectOptions } from "./boot-connect";
import {
  effectiveConnectionOAuthClient,
  isOperatorOAuthClientMaterial,
  parseConnectionOAuthClient,
  storedOAuthClientValues,
  type ConnectionOAuthClient,
} from "./connection-oauth-client";
import { decryptEnvironmentValue, encryptEnvironmentValue } from "./environment-crypto";

export type ConnectionOAuthClientBackfillReport = {
  apply: boolean;
  /** OAuth connections read. */
  scanned: number;
  /** Rows whose binding still held (left as they are, apart from a copy). */
  alreadyBound: number;
  /** Rows (newly or again) bound to a configured client, by its key. */
  boundToConfiguredClient: Record<string, number>;
  /** Rows bound to their own client. */
  boundToOwnClient: number;
  /** Credentials a configured client's secret was removed from. */
  secretCopiesDropped: number;
  /**
   * Connections whose stored client ID is a configured client's, but which
   * nothing proves were authorized with it (for example a client an
   * authorization server named in dynamic registration). They never receive
   * that client's secret; listed so an operator can decide on rotation.
   */
  unprovenConfiguredClientIds: string[];
  /** Rows whose credential could not be decrypted; left unchanged. */
  unreadable: string[];
  /** Rows that changed between the read and the write; a rerun picks them up. */
  raced: number;
};

type Row = {
  id: string;
  version: number;
  credential_encrypted: string;
  metadata: Record<string, unknown> | null;
  oauth_client: unknown;
};

type Plan = {
  oauthClient: ConnectionOAuthClient;
  bindingChanged: boolean;
  credential: Record<string, unknown> | null;
};

/** What the backfill does to one row; exported for tests. */
export function planConnectionOAuthClient(
  settings: Settings,
  input: {
    credential: Record<string, unknown>;
    metadata: Record<string, unknown>;
    oauthClient: ConnectionOAuthClient | null;
  },
): Plan & { unprovenConfiguredClientId: boolean } {
  const oauthClient = effectiveConnectionOAuthClient(settings, input);
  const stored = storedOAuthClientValues(input.credential, input.metadata);
  const deploymentMaterial = isOperatorOAuthClientMaterial(settings, stored);
  // A configured client's secret lives only in settings, and a custom API
  // sign-in app's only in its app row. A row bound to its own client keeps its
  // own secret unless it is a configured client's.
  const dropSecret =
    "client_secret" in input.credential &&
    (oauthClient.source !== "connection" || deploymentMaterial);
  let credential: Record<string, unknown> | null = null;
  if (dropSecret) {
    const { client_secret: _dropped, ...rest } = input.credential;
    credential = rest;
  }
  return {
    oauthClient,
    // A binding an earlier release left on a credential it replaced is
    // replaced too (effectiveConnectionOAuthClient).
    bindingChanged: JSON.stringify(input.oauthClient) !== JSON.stringify(oauthClient),
    credential,
    unprovenConfiguredClientId:
      oauthClient.source === "connection" &&
      isOperatorOAuthClientMaterial(settings, {
        ...(stored.clientId ? { clientId: stored.clientId } : {}),
      }),
  };
}

export async function backfillConnectionOAuthClients(
  sql: postgres.Sql,
  settings: Settings,
  options: { apply: boolean; batchSize?: number },
): Promise<ConnectionOAuthClientBackfillReport> {
  const key = environmentsEncryptionKeyBytes(settings);
  if (!key) throw new Error("OPENGENI_ENVIRONMENTS_ENCRYPTION_KEY is not configured");
  const batchSize = Math.max(1, Math.min(options.batchSize ?? 100, 1000));
  const report: ConnectionOAuthClientBackfillReport = {
    apply: options.apply,
    scanned: 0,
    alreadyBound: 0,
    boundToConfiguredClient: {},
    boundToOwnClient: 0,
    secretCopiesDropped: 0,
    unprovenConfiguredClientIds: [],
    unreadable: [],
    raced: 0,
  };
  let after = "00000000-0000-0000-0000-000000000000";
  for (;;) {
    const last = await sql.begin(async (tx) => {
      await tx`select set_config('lock_timeout', '2s', true)`;
      await tx`alter table connections no force row level security`;
      const rows = await tx<Row[]>`
        select id, version, credential_encrypted, metadata, oauth_client
        from connections
        where kind = 'oauth2' and id > ${after}::uuid
        order by id
        limit ${batchSize}`;
      for (const row of rows) {
        report.scanned += 1;
        let credential: Record<string, unknown>;
        try {
          const parsed: unknown = JSON.parse(
            decryptEnvironmentValue(key, row.credential_encrypted),
          );
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error();
          credential = parsed as Record<string, unknown>;
        } catch {
          report.unreadable.push(row.id);
          continue;
        }
        const existing = parseConnectionOAuthClient(row.oauth_client);
        const plan = planConnectionOAuthClient(settings, {
          credential,
          metadata: row.metadata ?? {},
          oauthClient: existing,
        });
        if (existing && !plan.bindingChanged) report.alreadyBound += 1;
        else if (plan.oauthClient.source === "operator")
          report.boundToConfiguredClient[plan.oauthClient.key] =
            (report.boundToConfiguredClient[plan.oauthClient.key] ?? 0) + 1;
        else report.boundToOwnClient += 1;
        if (plan.unprovenConfiguredClientId) report.unprovenConfiguredClientIds.push(row.id);
        if (plan.credential) report.secretCopiesDropped += 1;
        if (!options.apply || (!plan.bindingChanged && !plan.credential)) continue;
        const binding = JSON.stringify(plan.oauthClient);
        // A credential change advances the version like a refresh does, so a
        // refresh that read the old bundle cannot write its copy back.
        const updated = plan.credential
          ? await tx`
              update connections
              set oauth_client = ${binding}::text::jsonb,
                  credential_encrypted = ${encryptEnvironmentValue(key, JSON.stringify(plan.credential))},
                  version = version + 1,
                  verified_install_version = case
                    when verified_install_at is null then null else version + 1 end
              where id = ${row.id} and version = ${row.version}`
          : await tx`
              update connections
              set oauth_client = ${binding}::text::jsonb
              where id = ${row.id} and version = ${row.version}`;
        if (updated.count !== 1) report.raced += 1;
      }
      await tx`alter table connections force row level security`;
      return rows.length === batchSize ? rows[rows.length - 1]!.id : null;
    });
    if (!last) break;
    after = last;
  }
  return report;
}

/** Command-line entry; see the header. */
export async function runConnectionOAuthClientBackfillCli(
  argv: readonly string[] = process.argv,
): Promise<void> {
  const databaseUrl = process.env.OPENGENI_MIGRATIONS_DATABASE_URL;
  if (!databaseUrl) {
    throw new Error("Set OPENGENI_MIGRATIONS_DATABASE_URL to the migration owner database URL");
  }
  assertDatabaseUrl(databaseUrl, "OPENGENI_MIGRATIONS_DATABASE_URL");
  const settings = getSettings();
  const apply = argv.includes("--apply");
  const batchArgument = argv.find((value) => value.startsWith("--batch-size="));
  const schema = settings.dbSchema?.trim();
  if (schema && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(schema)) {
    throw new Error(`OPENGENI_DB_SCHEMA is not a valid Postgres identifier: ${schema}`);
  }
  const sql = postgres(databaseUrl, {
    max: 1,
    onnotice: () => undefined,
    ...(schema ? { connection: { search_path: `${schema},opengeni_private,public` } } : {}),
    ...databaseBootConnectOptions(databaseUrl),
  });
  try {
    const report = await backfillConnectionOAuthClients(sql, settings, {
      apply,
      ...(batchArgument ? { batchSize: Number(batchArgument.split("=")[1]) } : {}),
    });
    console.log(JSON.stringify(report, null, 2));
    if (report.unreadable.length > 0) process.exitCode = 1;
  } finally {
    await sql.end();
  }
}

if (import.meta.main) await runConnectionOAuthClientBackfillCli();
