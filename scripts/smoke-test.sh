#!/bin/sh
# NanoMail smoke test.
# Builds the image, starts the Compose stack as an isolated project, waits for
# the health endpoint, then runs the mail-server checks inside the container.
# Set NANOMAIL_SMOKE_IMAGE to test an existing local image instead of building.
# Usage: ./scripts/smoke-test.sh
set -eu

SCRIPT_DIR=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
REPO_ROOT=$(CDPATH='' cd -- "$SCRIPT_DIR/.." && pwd)
COMPOSE_FILE="$REPO_ROOT/docker-compose.yml"
TEST_SCRIPT="$SCRIPT_DIR/integration-test.sh"

if ! command -v docker >/dev/null 2>&1; then
  echo "error: docker is required for the smoke test" >&2
  exit 2
fi
if ! docker info >/dev/null 2>&1; then
  echo "error: cannot connect to the Docker daemon" >&2
  exit 2
fi
if ! docker compose version >/dev/null 2>&1; then
  echo "error: docker compose (v2) is required for the smoke test" >&2
  exit 2
fi
if [ ! -f "$COMPOSE_FILE" ] || [ ! -f "$TEST_SCRIPT" ]; then
  echo "error: missing $COMPOSE_FILE or $TEST_SCRIPT" >&2
  exit 2
fi

smoke_domain=${NANOMAIL_SMOKE_DOMAIN:-${NANOMAIL_E2E_DOMAIN:-example.com}}
smoke_hostname=${NANOMAIL_SMOKE_HOSTNAME:-${NANOMAIL_E2E_HOSTNAME:-mail.$smoke_domain}}
smoke_timeout=${NANOMAIL_SMOKE_TIMEOUT:-${NANOMAIL_E2E_TIMEOUT:-180}}
smoke_storage_size=${NANOMAIL_SMOKE_STORAGE_SIZE:-${NANOMAIL_E2E_STORAGE_SIZE:-256M}}
smoke_keep=${NANOMAIL_SMOKE_KEEP:-${NANOMAIL_E2E_KEEP:-0}}
smoke_image=${NANOMAIL_SMOKE_IMAGE:-}
run_id=$(date +%s)-$$
project="nanomail-smoke-$run_id"
container="nanomail-smoke-$run_id"
if [ -n "$smoke_image" ]; then
  if ! docker image inspect "$smoke_image" >/dev/null 2>&1; then
    echo "error: image $smoke_image is not available" >&2
    exit 2
  fi
  image="$smoke_image"
  remove_image=0
else
  image="nanomail:smoke-$run_id"
  remove_image=1
fi

# Do not read the host's .env file or touch a running stack's image, container
# or volumes. Compose interpolates these values from the environment.
export MAIL_DOMAIN="$smoke_domain"
export MAIL_HOSTNAME="$smoke_hostname"
export MAIL_USERS=postmaster
export SMTP_AUTH_USERS=
export MAIL_STORAGE_SIZE="$smoke_storage_size"
export MAIL_LOW_SPACE_PERCENT=10
export MAIL_SPACE_CHECK_INTERVAL=300
export ACME_ENABLED=false
export ACME_EMAIL=
export ACME_SERVER=letsencrypt
export ACME_CHECK_INTERVAL=43200
export ORIGIN=http://localhost:3000
export FORGEJO_URL=
export FORGEJO_CLIENT_ID=
export FORGEJO_CLIENT_SECRET=
export FORGEJO_ADMIN_TOKEN=
export FORGEJO_SYNC_INTERVAL=300
export FORGEJO_SYNC_ENABLED=false
export SESSION_SECRET=smoke-test-session-secret-not-for-production
export CLOUDFLARE_API_TOKEN=
export CLOUDFLARE_DNS_ENABLED=false
export CLOUDFLARE_DNS_INTERVAL=300
export CLOUDFLARE_ZONE_ID=
export CLOUDFLARE_PUBLIC_IP=
export CLOUDFLARE_PUBLIC_IPV6=
export CLOUDFLARE_DMARC_POLICY=quarantine
export CLOUDFLARE_TTL=300
export RSPAMD_URL=http://127.0.0.1:11334
export RSPAMD_BLACKLIST_URLS=
export RSPAMD_WHITELIST_URLS=
export RSPAMD_UPDATE_INTERVAL=21600
export NANOMAIL_IMAGE="$image"
export NANOMAIL_CONTAINER_NAME="$container"
export NANOMAIL_PUBLISH_SMTP="127.0.0.1::25"
export NANOMAIL_PUBLISH_HTTP="127.0.0.1::80"
export NANOMAIL_PUBLISH_SMTPS="127.0.0.1::465"
export NANOMAIL_PUBLISH_SUBMISSION="127.0.0.1::587"
export NANOMAIL_PUBLISH_WEBMAIL="127.0.0.1::3000"

compose() {
  docker compose -p "$project" -f "$COMPOSE_FILE" "$@"
}

cleanup() {
  status=$?
  trap - EXIT INT TERM
  if [ "$status" -ne 0 ]; then
    echo "== Container logs (last 100 lines)" >&2
    (compose logs --tail 100 mailserver || true) >&2
  fi
  if [ "$smoke_keep" = "1" ]; then
    echo "Kept Compose project $project, container $container and image $image"
  else
    compose down --volumes --remove-orphans >/dev/null 2>&1 || true
    if [ "$remove_image" = "1" ]; then
      docker image rm "$image" >/dev/null 2>&1 || true
    fi
  fi
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

if [ "$remove_image" = "1" ]; then
  echo "== Building $image"
  docker build --tag "$image" "$REPO_ROOT"
else
  echo "== Using prebuilt image $image"
fi

echo "== Starting Compose project $project"
compose up --detach

deadline=$(( $(date +%s) + smoke_timeout ))
while :; do
  state=$(docker inspect --format '{{.State.Status}}' "$container" 2>/dev/null || true)
  if [ "$state" = "exited" ] || [ "$state" = "dead" ]; then
    echo "error: container $container stopped before becoming healthy" >&2
    exit 1
  fi
  if [ "$state" = "running" ] \
    && docker exec "$container" wget -q -O /dev/null http://127.0.0.1:3000/healthz >/dev/null 2>&1; then
    echo "== Health endpoint is ready"
    break
  fi
  if [ "$(date +%s)" -ge "$deadline" ]; then
    echo "error: health endpoint did not become ready within ${smoke_timeout}s" >&2
    exit 1
  fi
  sleep 2
done

echo "== Running smoke checks inside $container"
docker exec -i "$container" env NANOMAIL_TEST_IN_CONTAINER=1 \
  MAIL_DOMAIN="$smoke_domain" \
  sh -s < "$TEST_SCRIPT"

echo "== Smoke test passed"
