# fresh.sh <db>: migrate and provision a fresh database from rc
cd /work/oq/rc/packages/db
docker exec oq-pg17 psql -qU postgres -c "drop database if exists $1 with (force)" -c "create database $1" 2>/dev/null
export OPENGENI_DATABASE_URL=postgres://postgres:oq@127.0.0.1:61779/$1 OPENGENI_APP_DATABASE_PASSWORD=x
(bun src/migrate.ts && bun src/provision-roles.ts) > /tmp/oq-shm/qt/fresh.$1.log 2>&1; echo "exit $?"; grep -i "error" /tmp/oq-shm/qt/fresh.$1.log | head -5
