#!/usr/bin/env bash
# Test environment only: before rolling a newer PR head onto the soak database,
# rename schema_migrations rows whose migration file the new head renumbered
# (same name after the ordinal, new ordinal), so the renamed files do not apply
# twice and only genuinely new migrations run.
#
#   soak/rename-migrations.sh <new-source-worktree>          # dry run: prints the renames
#   APPLY=1 soak/rename-migrations.sh <new-source-worktree>  # renames in one transaction
#
# A row is renamed only when its file is missing from the new head and exactly
# one new-head file has the same suffix and is not applied yet.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
source "$HERE/../lib/common.sh"
source "$HERE/../lib/kube.sh"
source "$HERE/../lib/sql.sh"
SRC=${1:?usage: soak/rename-migrations.sh <new-source-worktree>}
dir="$SRC/packages/db/drizzle"
[ -d "$dir" ] || { echo "no $dir" >&2; exit 2; }
applied=$(psql_tools -d opengeni -X -At -c "select name from schema_migrations order by name")
files=$(cd "$dir" && ls -1 [0-9]*.sql)
sql="begin;"
n=0
while read -r row; do
  [ -n "$row" ] || continue
  grep -qxF "$row" <<<"$files" && continue
  suffix=${row#*_}
  candidates=$(grep -E "^[0-9]+_${suffix//./\\.}\$" <<<"$files" | grep -vxF -f <(printf '%s\n' "$applied") || true)
  if [ "$(printf '%s' "$candidates" | grep -c .)" = 1 ]; then
    echo "rename $row -> $candidates"
    sql+=" update schema_migrations set name = '$candidates' where name = '$row';"
    n=$((n + 1))
  else
    echo "keep $row (no unique renumbered file in the new head)"
  fi
done <<<"$applied"
sql+=" commit;"
if [ "${APPLY:-0}" = 1 ] && [ "$n" -gt 0 ]; then
  psql_tools -d opengeni -X -v ON_ERROR_STOP=1 -c "$sql"
  echo "renamed $n rows"
else
  echo "$n renames (dry run; APPLY=1 to apply)"
fi
