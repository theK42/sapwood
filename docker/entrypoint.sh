#!/bin/sh
# Starts the server in the Docker image. With $SAPWOOD_LITESTREAM_URL set, it runs under
# Litestream, which replicates the database there continuously; when the volume has no
# database yet (a new machine, a lost volume), it's restored from there first.
# docs/HOSTING.md, Backups.
set -e

serve="node /app/packages/server/src/main.ts serve"

# With the database in Postgres, there's no file that lasts for Litestream to copy.
case "$SAPWOOD_DB" in
  postgres://* | postgresql://*) exec $serve "$@" ;;
esac

if [ -z "$SAPWOOD_LITESTREAM_URL" ]; then
  exec $serve "$@"
fi

export LITESTREAM_CONFIG="${LITESTREAM_CONFIG:-/app/docker/litestream.yml}"
export SAPWOOD_BACKUP="${SAPWOOD_BACKUP:-replicated by Litestream to $SAPWOOD_LITESTREAM_URL}"

# Nothing happens if the database is there already, or if the replica has nothing yet (a
# first start, which $SAPWOOD_INIT_ADMIN then sets up).
litestream restore -if-db-not-exists -if-replica-exists "$SAPWOOD_DB"

exec litestream replicate -exec "$serve $*"
