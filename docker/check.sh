#!/bin/sh
# Checks the Docker image, as CI does before publishing it:
#  1. without $SAPWOOD_LITESTREAM_URL, the server starts on its own and reminds about backups;
#  2. with it (a folder, as the replica), the server starts a project and replicates it; a
#     token is made and works;
#  3. the database's volume is thrown away, and a new container on an empty volume restores
#     from the replica alone: the project isn't started again, and the token still works.
#
#   sh docker/check.sh            builds the image first
#   IMAGE=<tag> sh docker/check.sh  uses one built already
set -eu

image="${IMAGE:-sapwood-check}"
[ -n "${IMAGE:-}" ] || docker build -t "$image" .

tmp=$(mktemp -d)
mkdir "$tmp/plain" "$tmp/first" "$tmp/second" "$tmp/replica"
names=""
cleanup() {
  for n in $names; do docker rm -f "$n" >/dev/null 2>&1 || true; done
  rm -rf "$tmp" 2>/dev/null || docker run --rm -v "$tmp:/t" alpine rm -rf /t/plain /t/first /t/second /t/replica
}
trap cleanup EXIT

fail() {
  echo "Check failed: $1" >&2
  for n in $names; do echo "--- $n" >&2; docker logs "$n" >&2 || true; done
  exit 1
}

# start <name> <port> <data folder> [env...]
start() {
  name="sapwood-check-$1"; port=$2; data=$3; shift 3
  names="$names $name"
  docker run -d --name "$name" -p "$port:8080" -e SAPWOOD_INIT_ADMIN=checker \
    -v "$tmp/$data:/data" -v "$tmp/replica:/replica" "$@" "$image" >/dev/null
  for _ in $(seq 60); do
    curl -fs "http://127.0.0.1:$port/healthz" >/dev/null 2>&1 && return 0
    sleep 1
  done
  fail "$name didn't answer /healthz"
}

me() { curl -fs -H "Authorization: Bearer $2" "http://127.0.0.1:$1/api/me"; }

echo "== Without Litestream"
start plain 18081 plain
docker logs sapwood-check-plain 2>&1 | grep -q "No backups are set up" || fail "no reminder about backups"
docker logs sapwood-check-plain 2>&1 | grep -q "Started the project" || fail "no project started"
echo "ok: serves, and reminds about backups"

echo "== With Litestream, replicating to a folder"
replica="-e SAPWOOD_LITESTREAM_URL=file:///replica"
start first 18082 first $replica
docker logs sapwood-check-first 2>&1 | grep -q "Backups: replicated by Litestream" || fail "serve didn't say it's replicated"
docker logs sapwood-check-first 2>&1 | grep -q "Started the project" || fail "no project started"
token=$(docker exec sapwood-check-first node packages/server/src/main.ts token checker --name check | tail -n 1)
me 18082 "$token" | grep -q '"login":"checker"' || fail "the token doesn't work"
echo "ok: serves, replicates, and the token works"
sleep 3  # Litestream syncs each second; stopping also makes it sync a last time
docker stop -t 20 sapwood-check-first >/dev/null
[ -n "$(ls -A "$tmp/replica")" ] || fail "nothing in the replica"

echo "== A new container on an empty volume, restored from the replica"
start second 18083 second $replica
if docker logs sapwood-check-second 2>&1 | grep -q "Started the project"; then fail "started a new project instead of restoring"; fi
me 18083 "$token" | grep -q '"login":"checker"' || fail "the token doesn't work after the restore"
echo "ok: restored, and the token still works"

echo
echo "The image works."
