import {
  RUNTIME_FULL_DML_TABLES,
  RUNTIME_READ_INSERT_TABLES,
  RUNTIME_READ_INSERT_UPDATE_TABLES,
  RUNTIME_READ_ONLY_TABLES,
  RUNTIME_READ_UPDATE_DELETE_TABLES,
  RUNTIME_UPDATE_COLUMNS,
  RUNTIME_READ_UPDATE_TABLES,
  SUBSCRIPTION_CUTOVER_READ_ONLY_TABLES,
} from "../runtime-posture/tables";
import { type AppRoleTarget, identifier, literal } from "./sql-text";

/** The schema itself and the runtime's rights on each table of the data schema. */
export function runtimeTableGrants({ role, schema }: AppRoleTarget): string {
  const runtimeFullDmlTables = `ARRAY[${RUNTIME_FULL_DML_TABLES.map(literal).join(", ")}]`;
  const runtimeReadOnlyTables = `ARRAY[${RUNTIME_READ_ONLY_TABLES.map(literal).join(", ")}]`;
  const runtimeReadUpdateTables = `ARRAY[${RUNTIME_READ_UPDATE_TABLES.map(literal).join(", ")}]`;
  const runtimeReadUpdateDeleteTables = `ARRAY[${RUNTIME_READ_UPDATE_DELETE_TABLES.map(literal).join(", ")}]`;
  // table -> "(column, …)" for a column-limited UPDATE; absent means the whole table.
  const runtimeUpdateColumns = `${literal(
    JSON.stringify(
      Object.fromEntries(
        Object.entries(RUNTIME_UPDATE_COLUMNS).map(([table, columns]) => [
          table,
          `(${columns.map(identifier).join(", ")})`,
        ]),
      ),
    ),
  )}::jsonb`;
  const runtimeReadInsertTables = `ARRAY[${RUNTIME_READ_INSERT_TABLES.map(literal).join(", ")}]`;
  const runtimeReadInsertUpdateTables = `ARRAY[${RUNTIME_READ_INSERT_UPDATE_TABLES.map(literal).join(", ")}]`;
  // (provider, table) pairs: read-only once the provider's cutover receipt exists.
  const cutoverReadOnlyTables = `ARRAY[${Object.entries(SUBSCRIPTION_CUTOVER_READ_ONLY_TABLES)
    .flatMap(([provider, tables]) =>
      tables.map((table) => `ARRAY[${literal(provider)}, ${literal(table)}]`),
    )
    .join(", ")}]::text[][]`;
  return `\
    EXECUTE format('GRANT CONNECT ON DATABASE %I TO %I', current_database(), ${literal(role)});
    IF to_regprocedure(format('%I.mcp_operation_command(jsonb,text,jsonb)', ${literal(schema)})) IS NOT NULL THEN
      EXECUTE format('REVOKE ALL ON FUNCTION %I.mcp_operation_command(jsonb,text,jsonb) FROM PUBLIC', ${literal(schema)});
      EXECUTE format('GRANT EXECUTE ON FUNCTION %I.mcp_operation_command(jsonb,text,jsonb) TO %I', ${literal(schema)}, ${literal(role)});
    END IF;
    EXECUTE format('GRANT USAGE ON SCHEMA %I TO %I', ${literal(schema)}, ${literal(role)});
    EXECUTE format('REVOKE CREATE ON SCHEMA %I FROM %I', ${literal(schema)}, ${literal(role)});
    EXECUTE format('REVOKE ALL PRIVILEGES ON ALL TABLES IN SCHEMA %I FROM %I', ${literal(schema)}, ${literal(role)});
    FOREACH runtime_table IN ARRAY ${runtimeFullDmlTables} LOOP
      IF to_regclass(format('%I.%I', ${literal(schema)}, runtime_table)) IS NOT NULL THEN
        EXECUTE format(
          'GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I.%I TO %I',
          ${literal(schema)},
          runtime_table,
          ${literal(role)}
        );
      END IF;
    END LOOP;
    FOREACH runtime_table IN ARRAY ${runtimeReadOnlyTables} LOOP
      IF to_regclass(format('%I.%I', ${literal(schema)}, runtime_table)) IS NOT NULL THEN
        EXECUTE format(
          'GRANT SELECT ON TABLE %I.%I TO %I',
          ${literal(schema)},
          runtime_table,
          ${literal(role)}
        );
      END IF;
    END LOOP;
    FOREACH runtime_table IN ARRAY ${runtimeReadUpdateTables} LOOP
      IF to_regclass(format('%I.%I', ${literal(schema)}, runtime_table)) IS NOT NULL THEN
        EXECUTE format(
          'GRANT SELECT, UPDATE ON TABLE %I.%I TO %I',
          ${literal(schema)},
          runtime_table,
          ${literal(role)}
        );
      END IF;
    END LOOP;
    FOREACH runtime_table IN ARRAY ${runtimeReadUpdateDeleteTables} LOOP
      IF to_regclass(format('%I.%I', ${literal(schema)}, runtime_table)) IS NOT NULL THEN
        EXECUTE format(
          'GRANT SELECT, DELETE ON TABLE %I.%I TO %I',
          ${literal(schema)},
          runtime_table,
          ${literal(role)}
        );
        EXECUTE format(
          'GRANT UPDATE %s ON TABLE %I.%I TO %I',
          coalesce(${runtimeUpdateColumns} ->> runtime_table, ''),
          ${literal(schema)},
          runtime_table,
          ${literal(role)}
        );
      END IF;
    END LOOP;
    FOREACH runtime_table IN ARRAY ${runtimeReadInsertTables} LOOP
      IF to_regclass(format('%I.%I', ${literal(schema)}, runtime_table)) IS NOT NULL THEN
        EXECUTE format(
          'GRANT SELECT, INSERT ON TABLE %I.%I TO %I',
          ${literal(schema)},
          runtime_table,
          ${literal(role)}
        );
      END IF;
    END LOOP;
    FOREACH runtime_table IN ARRAY ${runtimeReadInsertUpdateTables} LOOP
      IF to_regclass(format('%I.%I', ${literal(schema)}, runtime_table)) IS NOT NULL THEN
        EXECUTE format(
          'GRANT SELECT, INSERT, UPDATE ON TABLE %I.%I TO %I',
          ${literal(schema)},
          runtime_table,
          ${literal(role)}
        );
      END IF;
    END LOOP;
    -- A provider's legacy subscription tables: full DML for an older binary
    -- until its drained cutover receipt exists, then read-only forensics.
    FOREACH cutover_pair SLICE 1 IN ARRAY ${cutoverReadOnlyTables} LOOP
      IF to_regclass(format('%I.%I', ${literal(schema)}, cutover_pair[2])) IS NOT NULL THEN
        -- Dynamic, so a database before 0712 (no receipt reader) plans this block.
        cutover_committed := false;
        IF to_regprocedure('opengeni_private.subscription_provider_cutover_committed(text)') IS NOT NULL THEN
          EXECUTE 'SELECT opengeni_private.subscription_provider_cutover_committed($1)'
            INTO cutover_committed USING cutover_pair[1];
        END IF;
        EXECUTE format(
          CASE WHEN coalesce(cutover_committed, false)
            THEN 'GRANT SELECT ON TABLE %I.%I TO %I'
            ELSE 'GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I.%I TO %I' END,
          ${literal(schema)},
          cutover_pair[2],
          ${literal(role)}
        );
      END IF;
    END LOOP;
`;
}
