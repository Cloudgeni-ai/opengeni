#!/usr/bin/env bash
# Idempotent database bootstrap on the test flexible server, run through the
# loadtest-tools pod (psql with the loadtest-credentials Secret):
#   - opengeni_temporal login role owning the temporal and temporal_visibility
#     databases (the role/database layout db:provision-roles creates), with
#     btree_gin in temporal_visibility (upstream visibility schema);
#   - pg_stat_statements in the opengeni and temporal databases.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
source "$HERE/../lib/common.sh"
source "$HARNESS_DIR/lib/sql.sh"
psql_tools -d postgres -v ON_ERROR_STOP=1 -q <<'SQL'
\set pw `echo "$PG_TEMPORAL_PASSWORD"`
SELECT format('CREATE ROLE opengeni_temporal LOGIN PASSWORD %L', :'pw') WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'opengeni_temporal') \gexec
SELECT format('ALTER ROLE opengeni_temporal PASSWORD %L', :'pw') \gexec
GRANT opengeni_temporal TO opengeniadmin;
SELECT 'CREATE DATABASE temporal OWNER opengeni_temporal' WHERE NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = 'temporal') \gexec
SELECT 'CREATE DATABASE temporal_visibility OWNER opengeni_temporal' WHERE NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = 'temporal_visibility') \gexec
SQL
psql_tools -d temporal_visibility -v ON_ERROR_STOP=1 -q -c 'CREATE EXTENSION IF NOT EXISTS btree_gin' -c 'GRANT ALL ON SCHEMA public TO opengeni_temporal'
psql_tools -d temporal -v ON_ERROR_STOP=1 -q -c 'CREATE EXTENSION IF NOT EXISTS pg_stat_statements' -c 'GRANT ALL ON SCHEMA public TO opengeni_temporal'
psql_tools -d opengeni -v ON_ERROR_STOP=1 -q -c 'CREATE EXTENSION IF NOT EXISTS pg_stat_statements'
psql_tools -d postgres -At -c "select 'databases: ' || string_agg(datname, ',' order by datname) from pg_database where datname in ('opengeni','temporal','temporal_visibility')"
