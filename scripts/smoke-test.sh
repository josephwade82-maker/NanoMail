#!/bin/sh
# NanoMail smoke test.
# Builds the image, starts the Compose stack as an isolated project, waits for
# the health endpoint, runs the mail-server checks inside the container, then
# checks backup, wipe and restore of mail data and DKIM keys.
# Set NANOMAIL_SMOKE_IMAGE to test an existing local image instead of building.
# Set NANOMAIL_SMOKE_ARCH to amd64 or arm64 to fail if the image has a different
# architecture. It requires NANOMAIL_SMOKE_IMAGE.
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
smoke_arch=${NANOMAIL_SMOKE_ARCH:-}
case "$smoke_arch" in
  ''|amd64|arm64) ;;
  *)
    echo "error: NANOMAIL_SMOKE_ARCH must be amd64 or arm64" >&2
    exit 2
    ;;
esac
if [ -n "$smoke_arch" ] && [ -z "$smoke_image" ]; then
  echo "error: NANOMAIL_SMOKE_ARCH requires NANOMAIL_SMOKE_IMAGE" >&2
  exit 2
fi
run_id=$(date +%s)-$$
project="nanomail-smoke-$run_id"
container="nanomail-smoke-$run_id"
if [ -n "$smoke_image" ]; then
  if ! docker image inspect "$smoke_image" >/dev/null 2>&1; then
    echo "error: image $smoke_image is not available" >&2
    exit 2
  fi
  if [ -n "$smoke_arch" ]; then
    actual_arch=$(docker image inspect --format '{{.Architecture}}' "$smoke_image")
    if [ "$actual_arch" != "$smoke_arch" ]; then
      echo "error: image $smoke_image architecture is $actual_arch, expected $smoke_arch" >&2
      exit 2
    fi
    echo "== Image $smoke_image has architecture $actual_arch"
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

wait_for_health() {
  health_stage=$1
  health_deadline=$(( $(date +%s) + smoke_timeout ))
  while :; do
    health_state=$(docker inspect --format '{{.State.Status}}' "$container" 2>/dev/null || true)
    if [ "$health_state" = "exited" ] || [ "$health_state" = "dead" ]; then
      echo "error: container $container stopped before becoming healthy ($health_stage)" >&2
      exit 1
    fi
    if [ "$health_state" = "running" ] \
      && docker exec "$container" wget -q -O /dev/null http://127.0.0.1:3000/healthz >/dev/null 2>&1; then
      echo "== Health endpoint is ready ($health_stage)"
      return 0
    fi
    if [ "$(date +%s)" -ge "$health_deadline" ]; then
      echo "error: health endpoint did not become ready within ${smoke_timeout}s ($health_stage)" >&2
      exit 1
    fi
    sleep 2
  done
}

if [ "$remove_image" = "1" ]; then
  echo "== Building $image"
  docker build --tag "$image" "$REPO_ROOT"
else
  echo "== Using prebuilt image $image"
fi

echo "== Starting Compose project $project"
compose up --detach
wait_for_health "after start"

echo "== Running smoke checks inside $container"
docker exec -i "$container" env NANOMAIL_TEST_IN_CONTAINER=1 \
  MAIL_DOMAIN="$smoke_domain" \
  sh -s < "$TEST_SCRIPT"

smoke_backup_name="smoke-backup-$run_id"
echo "== Running backup, wipe and restore check inside $container"
docker exec -i "$container" env NANOMAIL_TEST_IN_CONTAINER=1 \
  MAIL_DOMAIN="$smoke_domain" \
  NANOMAIL_SMOKE_BACKUP_TOKEN="$run_id" \
  sh -s <<'SH'
set -eu
umask 077

backup_script=/usr/local/bin/backup-restore.sh
backup_dir="/tmp/nanomail-smoke-backup-$$"
backup_file="$backup_dir/backup.tar.gz"
listing_file="$backup_dir/archive-list.txt"
sample_dir=/var/mail/vmail/postmaster/new
sample_name="smoke-backup-$NANOMAIL_SMOKE_BACKUP_TOKEN"
sample_file="$sample_dir/$sample_name"
dkim_dir=/var/lib/rspamd/dkim
dkim_key="$dkim_dir/$MAIL_DOMAIN.mail.key"

cleanup_smoke() {
  rm -rf -- "$backup_dir"
}
trap cleanup_smoke EXIT INT TERM

if [ ! -x "$backup_script" ]; then
  echo "error: backup script not found: $backup_script" >&2
  exit 1
fi
if [ ! -f "$dkim_key" ]; then
  echo "error: DKIM key not found: $dkim_key" >&2
  exit 1
fi

mkdir -p "$sample_dir"
sample_token="NanoMail smoke backup restore $NANOMAIL_SMOKE_BACKUP_TOKEN"
printf 'From: Smoke Test <sender@example.com>\r\nTo: Postmaster <postmaster@example.com>\r\nSubject: NanoMail smoke backup %s\r\nDate: Mon, 21 Dec 2026 12:00:00 +0000\r\nMessage-ID: <%s@example.com>\r\nMIME-Version: 1.0\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n%s\r\n' \
  "$NANOMAIL_SMOKE_BACKUP_TOKEN" "$NANOMAIL_SMOKE_BACKUP_TOKEN" "$sample_token" > "$sample_file"
chown vmail:vmail "$sample_file"
chmod 600 "$sample_file"

sample_checksum=$(sha256sum "$sample_file" | awk '{ print $1 }')
dkim_checksum=$(sha256sum "$dkim_key" | awk '{ print $1 }')
if [ -z "$sample_checksum" ] || [ -z "$dkim_checksum" ]; then
  echo "error: could not checksum smoke data before backup" >&2
  exit 1
fi

mkdir -p "$backup_dir"
echo "Creating backup archive"
NANOMAIL_BACKUP_MANAGE_SERVICES=1 "$backup_script" backup "$backup_file"
if [ ! -s "$backup_file" ]; then
  echo "error: backup archive is empty" >&2
  exit 1
fi
"$backup_script" validate "$backup_file"

tar -tzf "$backup_file" > "$listing_file"
if ! grep -Fq "var/mail/vmail/postmaster/new/$sample_name" "$listing_file"; then
  echo "error: backup archive does not contain the smoke sample mail" >&2
  exit 1
fi
if ! grep -Fq "var/lib/rspamd/dkim/$MAIL_DOMAIN.mail.key" "$listing_file"; then
  echo "error: backup archive does not contain the DKIM key" >&2
  exit 1
fi
echo "Backup archive contains the sample mail and DKIM key"

wipe_dir() {
  wipe_target=$1
  rm -rf -- "$wipe_target"/* "$wipe_target"/.[!.]* "$wipe_target"/..?*
}
wipe_dir /var/mail/vmail
wipe_dir "$dkim_dir"
if [ -e "$sample_file" ] || [ -e "$dkim_key" ]; then
  echo "error: mail data or DKIM key remains after wipe" >&2
  exit 1
fi
if [ -n "$(ls -A /var/mail/vmail)" ] || [ -n "$(ls -A "$dkim_dir")" ]; then
  echo "error: mail or DKIM directory is not empty after wipe" >&2
  exit 1
fi
echo "Mail data and DKIM keys wiped"

echo "Restoring backup archive"
NANOMAIL_BACKUP_MANAGE_SERVICES=1 "$backup_script" restore "$backup_file"

if [ ! -f "$sample_file" ] || [ ! -f "$dkim_key" ]; then
  echo "error: restored data is missing mail or DKIM key" >&2
  exit 1
fi
restored_sample_checksum=$(sha256sum "$sample_file" | awk '{ print $1 }')
restored_dkim_checksum=$(sha256sum "$dkim_key" | awk '{ print $1 }')
if [ "$restored_sample_checksum" != "$sample_checksum" ]; then
  echo "error: restored sample mail does not match the backup" >&2
  exit 1
fi
if [ "$restored_dkim_checksum" != "$dkim_checksum" ]; then
  echo "error: restored DKIM key does not match the backup" >&2
  exit 1
fi
if ! grep -Fq "$sample_token" "$sample_file"; then
  echo "error: restored sample mail has unexpected content" >&2
  exit 1
fi
echo "Restored mail data and DKIM key match the backup"
SH

wait_for_health "after backup and restore"
docker exec --user vmail "$container" test -r "/var/mail/vmail/postmaster/new/$smoke_backup_name"
docker exec --user rspamd "$container" test -r "/var/lib/rspamd/dkim/$smoke_domain.mail.key"
echo "== Backup, wipe and restore check passed"

echo "== Smoke test passed"
