#!/bin/sh
# NanoMail image upgrade test.
# Starts the previous image, adds sample mail and a sender-list entry, backs up
# the data with the new image's backup script, starts the new image on the same
# volumes, checks health and mail access, then restores the old backup on the
# new image.
#
# Usage:
#   NANOMAIL_PREVIOUS_IMAGE=<image> NANOMAIL_NEW_IMAGE=<image> ./scripts/upgrade-test.sh
set -eu
umask 077

# TEST BRANCH ONLY: force an arm64 failure to verify the failure issue.
if [ "${GITHUB_ACTIONS:-}" = "true" ] && [ "${NANOMAIL_UPGRADE_ARCH:-}" = "arm64" ]; then
  echo "error: intentional arm64 upgrade failure to verify the scheduled failure issue" >&2
  exit 1
fi

SCRIPT_DIR=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
REPO_ROOT=$(CDPATH='' cd -- "$SCRIPT_DIR/.." && pwd)
COMPOSE_FILE="$REPO_ROOT/docker-compose.yml"

previous_image=${NANOMAIL_PREVIOUS_IMAGE:-}
new_image=${NANOMAIL_NEW_IMAGE:-}
upgrade_arch=${NANOMAIL_UPGRADE_ARCH:-}

if [ -z "$previous_image" ] || [ -z "$new_image" ]; then
  echo "error: set NANOMAIL_PREVIOUS_IMAGE and NANOMAIL_NEW_IMAGE to local image names" >&2
  exit 2
fi
case "$upgrade_arch" in
  ''|amd64|arm64) ;;
  *)
    echo "error: NANOMAIL_UPGRADE_ARCH must be amd64 or arm64" >&2
    exit 2
    ;;
esac

if ! command -v docker >/dev/null 2>&1; then
  echo "error: docker is required for the upgrade test" >&2
  exit 2
fi
if ! docker info >/dev/null 2>&1; then
  echo "error: cannot connect to the Docker daemon" >&2
  exit 2
fi
if ! docker compose version >/dev/null 2>&1; then
  echo "error: docker compose (v2) is required for the upgrade test" >&2
  exit 2
fi
if [ ! -f "$COMPOSE_FILE" ]; then
  echo "error: missing $COMPOSE_FILE" >&2
  exit 2
fi
for image in "$previous_image" "$new_image"; do
  if ! docker image inspect "$image" >/dev/null 2>&1; then
    echo "error: image $image is not available; pull or build it first" >&2
    exit 2
  fi
done
if [ -n "$upgrade_arch" ]; then
  for image in "$previous_image" "$new_image"; do
    actual_arch=$(docker image inspect --format '{{.Architecture}}' "$image")
    if [ "$actual_arch" != "$upgrade_arch" ]; then
      echo "error: image $image architecture is $actual_arch, expected $upgrade_arch" >&2
      exit 2
    fi
  done
fi

upgrade_domain=${NANOMAIL_UPGRADE_DOMAIN:-example.com}
upgrade_hostname=${NANOMAIL_UPGRADE_HOSTNAME:-mail.$upgrade_domain}
upgrade_timeout=${NANOMAIL_UPGRADE_TIMEOUT:-180}
upgrade_storage_size=${NANOMAIL_UPGRADE_STORAGE_SIZE:-256M}
upgrade_keep=${NANOMAIL_UPGRADE_KEEP:-0}
run_id=$(date +%s)-$$
project="nanomail-upgrade-$run_id"
container="nanomail-upgrade-$run_id"
archive_dir=
script_container=

# Do not read the host's .env file or touch a running stack's image, container
# or volumes. Compose interpolates these values from the environment.
export MAIL_DOMAIN="$upgrade_domain"
export MAIL_HOSTNAME="$upgrade_hostname"
export MAIL_USERS=postmaster
export SMTP_AUTH_USERS=
export MAIL_STORAGE_SIZE="$upgrade_storage_size"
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
export SESSION_SECRET=upgrade-test-session-secret-not-for-production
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
export NANOMAIL_IMAGE="$previous_image"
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
  cleanup_status=$?
  trap - EXIT INT TERM
  if [ -n "$script_container" ]; then
    docker rm -f "$script_container" >/dev/null 2>&1 || true
  fi
  if [ "$cleanup_status" -ne 0 ]; then
    echo "== Container logs (last 100 lines)" >&2
    (compose logs --tail 100 mailserver || true) >&2
  fi
  if [ "$upgrade_keep" = "1" ]; then
    echo "Kept Compose project $project, container $container and archive directory $archive_dir"
  else
    compose down --volumes --remove-orphans >/dev/null 2>&1 || true
    if [ -n "$archive_dir" ]; then
      rm -rf -- "$archive_dir"
    fi
  fi
  exit "$cleanup_status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

wait_for_health() {
  health_stage=$1
  health_deadline=$(( $(date +%s) + upgrade_timeout ))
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
      echo "error: health endpoint did not become ready within ${upgrade_timeout}s ($health_stage)" >&2
      exit 1
    fi
    sleep 2
  done
}

verify_running_image() {
  verify_image=$1
  verify_expected_id=$(docker image inspect --format '{{.Id}}' "$verify_image")
  verify_actual_id=$(docker inspect --format '{{.Image}}' "$container")
  if [ "$verify_actual_id" != "$verify_expected_id" ]; then
    echo "error: container $container runs image ID $verify_actual_id, expected $verify_expected_id ($verify_image)" >&2
    exit 1
  fi
  echo "== Container $container runs $verify_image"
}

write_sample_mail() {
  sample_mail_name=$1
  docker exec -i "$container" env SAMPLE_NAME="$sample_mail_name" sh -s <<'SH'
set -eu
mkdir -p /var/mail/vmail/postmaster/new /var/mail/vmail/postmaster/cur /var/mail/vmail/postmaster/tmp
file="/var/mail/vmail/postmaster/new/$SAMPLE_NAME"
printf 'From: Upgrade Test <sender@example.com>\r\nTo: Postmaster <postmaster@example.com>\r\nSubject: NanoMail upgrade sample %s\r\nDate: Fri, 19 Dec 2026 12:00:00 +0000\r\nMessage-ID: <%s@example.com>\r\nMIME-Version: 1.0\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nSample mail from the NanoMail upgrade test %s.\r\n' \
  "$SAMPLE_NAME" "$SAMPLE_NAME" "$SAMPLE_NAME" > "$file"
chown vmail:vmail "$file"
chmod 600 "$file"
SH
}

assert_mail_access() {
  access_mail_path=$1
  access_expected_token=$2
  access_stage=$3
  if ! access_mail_body=$(docker exec --user vmail "$container" cat "$access_mail_path" 2>/dev/null); then
    echo "error: sample mail is not readable by vmail ($access_stage)" >&2
    exit 1
  fi
  case "$access_mail_body" in
    *"NanoMail upgrade sample $access_expected_token"*) ;;
    *)
      echo "error: sample mail content does not match ($access_stage)" >&2
      exit 1
      ;;
  esac
  echo "== Sample mail is readable by vmail ($access_stage)"
}

add_map_entry() {
  add_map_value=$1
  docker exec "$container" env MAP_ENTRY="$add_map_value" sh -c \
    'printf "%s\n" "$MAP_ENTRY" >> /var/lib/rspamd-maps/user/user-whitelist.map'
}

map_contains() {
  contains_map_value=$1
  docker exec "$container" env MAP_ENTRY="$contains_map_value" sh -c \
    'grep -Fq "$MAP_ENTRY" /var/lib/rspamd-maps/user/user-whitelist.map'
}

dkim_checksum() {
  docker exec "$container" sha256sum "/var/lib/rspamd/dkim/$upgrade_domain.mail.key" | awk '{ print $1 }'
}

archive_dir=$(mktemp -d)
archive="$archive_dir/nanomail-upgrade-backup.tar.gz"
archive_listing="$archive_dir/archive-list.txt"
sample_name="upgrade-$run_id"
post_sample_name="upgrade-after-$run_id"
sample_path="/var/mail/vmail/postmaster/new/$sample_name"
post_sample_path="/var/mail/vmail/postmaster/new/$post_sample_name"
old_map_entry="postmaster@$upgrade_domain|upgrade-$run_id@example.com"
new_map_entry="postmaster@$upgrade_domain|upgrade-after-$run_id@example.com"

previous_id=$(docker image inspect --format '{{.Id}}' "$previous_image")
new_id=$(docker image inspect --format '{{.Id}}' "$new_image")
echo "== Previous image: $previous_image ($previous_id)"
echo "== New image: $new_image ($new_id)"
if [ "$previous_id" = "$new_id" ]; then
  echo "== Previous and new images have the same ID; this run tests restart and backup restore."
fi

echo "== Starting the previous image"
compose up --detach
wait_for_health "previous image"
verify_running_image "$previous_image"
previous_container_id=$(docker inspect --format '{{.Id}}' "$container")

write_sample_mail "$sample_name"
echo "== Added sample mail $sample_name to the previous image"
assert_mail_access "$sample_path" "$sample_name" "previous image"

add_map_entry "$old_map_entry"
if ! map_contains "$old_map_entry"; then
  echo "error: sender-list entry was not written on the previous image" >&2
  exit 1
fi
dkim_before=$(dkim_checksum)
if [ -z "$dkim_before" ]; then
  echo "error: could not read the DKIM key checksum on the previous image" >&2
  exit 1
fi

# Copy the new image's backup script through the host so the previous image
# container can run it without changing its image.
echo "== Copying the backup script from the new image"
script_container="nanomail-upgrade-script-$run_id"
docker create --name "$script_container" "$new_image" >/dev/null
if ! docker cp "$script_container:/usr/local/bin/backup-restore.sh" "$archive_dir/backup-restore.sh"; then
  echo "error: new image $new_image does not contain /usr/local/bin/backup-restore.sh" >&2
  exit 1
fi
docker rm "$script_container" >/dev/null
script_container=
docker cp "$archive_dir/backup-restore.sh" "$container:/tmp/nanomail-backup-restore.sh"
docker exec "$container" chmod 755 /tmp/nanomail-backup-restore.sh
echo "== Backing up the previous image data with the new image backup script"
compose exec -T mailserver env NANOMAIL_BACKUP_IN_CONTAINER=1 \
  /tmp/nanomail-backup-restore.sh backup - > "$archive"
if [ ! -s "$archive" ]; then
  echo "error: backup archive is empty" >&2
  exit 1
fi
if ! tar -tzf "$archive" > "$archive_listing" 2>/dev/null; then
  echo "error: backup archive is not a valid gzip-compressed tar archive" >&2
  exit 1
fi
if ! grep -Fq "var/mail/vmail/postmaster/new/$sample_name" "$archive_listing"; then
  echo "error: backup archive does not contain the sample mail" >&2
  exit 1
fi
echo "== Backup archive contains the sample mail"

echo "== Starting the new image on the same volumes"
export NANOMAIL_IMAGE="$new_image"
compose up --detach --force-recreate
wait_for_health "new image"
verify_running_image "$new_image"
new_container_id=$(docker inspect --format '{{.Id}}' "$container")
if [ "$new_container_id" = "$previous_container_id" ]; then
  echo "error: the new image did not start in a new container" >&2
  exit 1
fi

assert_mail_access "$sample_path" "$sample_name" "new image"
if ! map_contains "$old_map_entry"; then
  echo "error: sender-list entry was lost after the image upgrade" >&2
  exit 1
fi
if [ "$(dkim_checksum)" != "$dkim_before" ]; then
  echo "error: the DKIM key changed after the image upgrade" >&2
  exit 1
fi
echo "== Mail, sender list and DKIM key survived the image upgrade"

write_sample_mail "$post_sample_name"
add_map_entry "$new_map_entry"
echo "== Added post-upgrade data to test backup restore"

echo "== Restoring the old backup on the new image"
compose exec -T mailserver env NANOMAIL_BACKUP_IN_CONTAINER=1 \
  /usr/local/bin/backup-restore.sh validate - < "$archive"
compose exec -T mailserver env NANOMAIL_BACKUP_IN_CONTAINER=1 \
  /usr/local/bin/backup-restore.sh restore - < "$archive"
wait_for_health "new image after restore"
verify_running_image "$new_image"

assert_mail_access "$sample_path" "$sample_name" "after restore"
if ! map_contains "$old_map_entry"; then
  echo "error: the restored backup lost the old sender-list entry" >&2
  exit 1
fi
if map_contains "$new_map_entry"; then
  echo "error: restore kept the post-upgrade sender-list entry" >&2
  exit 1
fi
if docker exec "$container" test -e "$post_sample_path"; then
  echo "error: restore kept the post-upgrade sample mail" >&2
  exit 1
fi
if [ "$(dkim_checksum)" != "$dkim_before" ]; then
  echo "error: the DKIM key changed after the backup restore" >&2
  exit 1
fi
echo "== Old backup restored mail, sender list and DKIM key on the new image"

echo "== Upgrade and restore test passed"
