#!/bin/sh
# NanoMail backup and restore for the mail filesystem, DKIM keys and sender maps.
# On the host, the script uses Docker Compose to reach the mailserver container:
#   ./scripts/backup-restore.sh backup [ARCHIVE|-]
#   ./scripts/backup-restore.sh restore [ARCHIVE|-]
# Inside the container it works on the local data directories.
set -eu
set -f
umask 077

log() { printf '[backup-restore] %s\n' "$*" >&2; }
die() { log "error: $*"; exit 1; }

usage_host() {
  cat >&2 <<'EOF'
Usage:
  ./scripts/backup-restore.sh backup [ARCHIVE|-]
  ./scripts/backup-restore.sh restore [ARCHIVE|-]

Backup saves mail files, DKIM keys and sender maps in a gzip-compressed tar archive.
Without ARCHIVE, backup creates nanomail-backup-<timestamp>.tar.gz in the current directory.
Use - to write the backup to stdout, or to read a restore archive from stdin.
Restore replaces the current mail files, DKIM keys and sender maps.
EOF
}

usage_local() {
  cat >&2 <<'EOF'
Usage (inside the mailserver container):
  backup-restore.sh backup [ARCHIVE|-]
  backup-restore.sh restore [ARCHIVE|-]
  backup-restore.sh validate [ARCHIVE|-]

Without ARCHIVE or with -, backup writes the archive to stdout and restore reads it from stdin.
EOF
}

# ---------------------------------------------------------------------------
# Host mode: stream the archive through docker compose exec.
# ---------------------------------------------------------------------------
if [ "${NANOMAIL_BACKUP_IN_CONTAINER:-}" != 1 ] && [ ! -f /etc/smtpd/smtpd.conf ]; then
  action=${1:-}
  [ "$#" -gt 0 ] && shift
  case "$action" in
    backup|restore) ;;
    -h|--help|help)
      usage_host
      exit 0
      ;;
    '')
      usage_host
      exit 2
      ;;
    *)
      log "error: unknown command: $action"
      usage_host
      exit 2
      ;;
  esac
  if [ "$#" -gt 1 ]; then
    log "error: too many arguments"
    usage_host
    exit 2
  fi
  if ! command -v docker >/dev/null 2>&1; then
    die "docker is required to reach the mailserver container"
  fi
  compose_exec() {
    docker compose exec -T mailserver env NANOMAIL_BACKUP_IN_CONTAINER=1 \
      /usr/local/bin/backup-restore.sh "$@"
  }

  if [ "$action" = backup ]; then
    archive=${1:-}
    if [ -z "$archive" ]; then
      archive="nanomail-backup-$(date -u +%Y%m%d-%H%M%S).tar.gz"
    fi
    if [ "$archive" = "-" ]; then
      compose_exec backup
      exit $?
    fi
    tmp="${archive}.tmp.$$"
    if compose_exec backup > "$tmp"; then
      chmod 600 "$tmp" 2>/dev/null || true
      mv -f -- "$tmp" "$archive"
      log "backup saved to $archive"
    else
      rc=$?
      rm -f -- "$tmp"
      die "backup failed (docker compose exit $rc)"
    fi
    exit 0
  fi

  archive=${1:-}
  if [ -n "$archive" ] && [ "$archive" != "-" ]; then
    [ -f "$archive" ] || die "archive not found: $archive"
    if ! compose_exec restore < "$archive"; then
      die "restore failed"
    fi
  else
    if [ -t 0 ] && [ -z "$archive" ]; then
      usage_host
      exit 2
    fi
    compose_exec restore || die "restore failed"
  fi
  exit 0
fi

# ---------------------------------------------------------------------------
# Container mode.
# ---------------------------------------------------------------------------
MAIL_MOUNT="${MAIL_MOUNT:-/var/mail}"
MAIL_VROOT="${MAILDIR_ROOT:-$MAIL_MOUNT/vmail}"
DKIM_DIR="${DKIM_DIR:-/var/lib/rspamd/dkim}"
MAP_DIR="${MAP_DIR:-/var/lib/rspamd-maps}"
SUPERVISOR_CONF="${SUPERVISOR_CONF:-/etc/supervisord.conf}"
SUPERVISOR_SOCKET="${SUPERVISOR_SOCKET:-/run/supervisor.sock}"
MAIL_OWNER="${NANOMAIL_MAIL_OWNER:-vmail:vmail}"
DKIM_OWNER="${NANOMAIL_DKIM_OWNER:-rspamd:rspamd}"
MAP_OWNER="${NANOMAIL_MAP_OWNER:-rspamd:rspamd}"
MAP_USER_OWNER="${NANOMAIL_MAP_USER_OWNER:-vmail:rspamd}"

normalize_path() {
  p=$1
  case "$p" in
    /*) ;;
    *) p="$(pwd)/$p" ;;
  esac
  while [ "$p" != "/" ] && [ "${p%/}" != "$p" ]; do
    p=${p%/}
  done
  case "/$p/" in
    */../*) die "path must not contain '..': $1" ;;
  esac
  case "$p" in
    /|/var|/var/mail|/var/lib|/var/lib/rspamd|/var/lib/rspamd-maps)
      die "unsafe path: $1"
      ;;
  esac
  printf '%s\n' "$p"
}

listing_tmp=
backup_tmp=
archive_tmp=
stage_tmp=
services_stopped=0
SERVICES_STOP_ORDER="smtpd webmail forgejo-sync rspamd-updater rspamd"
SERVICES_START_ORDER="rspamd rspamd-updater smtpd forgejo-sync webmail"

detect_services() {
  mode="${NANOMAIL_BACKUP_MANAGE_SERVICES:-auto}"
  case "$mode" in
    0|false|no|off) return 1 ;;
    1|true|yes|on)
      command -v supervisorctl >/dev/null 2>&1
      return $?
      ;;
    *)
      command -v supervisorctl >/dev/null 2>&1 && [ -S "$SUPERVISOR_SOCKET" ]
      return $?
      ;;
  esac
}

stop_services() {
  if ! detect_services; then
    log "supervisord is not running; restoring files without stopping services"
    return 0
  fi
  services_stopped=1
  for service in $SERVICES_STOP_ORDER; do
    if out=$(supervisorctl -c "$SUPERVISOR_CONF" stop "$service" 2>&1); then
      log "stopped $service for restore"
    else
      case "$out" in
        *"not running"*|*"no such process"*|*"no such file"*) ;;
        *) log "warning: could not stop $service: $out" ;;
      esac
    fi
  done
}

start_services() {
  [ "$services_stopped" -eq 1 ] || return 0
  services_stopped=0
  for service in $SERVICES_START_ORDER; do
    if out=$(supervisorctl -c "$SUPERVISOR_CONF" start "$service" 2>&1); then
      log "started $service"
    else
      case "$out" in
        *"already started"*|*"no such process"*) ;;
        *) log "warning: could not start $service: $out" ;;
      esac
    fi
  done
}

cleanup() {
  status=$?
  trap - EXIT INT TERM
  if [ "$services_stopped" -eq 1 ]; then
    start_services
  fi
  if [ -n "$listing_tmp" ]; then
    rm -f -- "$listing_tmp" 2>/dev/null || true
  fi
  if [ -n "$backup_tmp" ]; then
    rm -f -- "$backup_tmp" 2>/dev/null || true
  fi
  if [ -n "$archive_tmp" ]; then
    rm -f -- "$archive_tmp" 2>/dev/null || true
  fi
  if [ -n "$stage_tmp" ]; then
    rm -rf -- "$stage_tmp" 2>/dev/null || true
  fi
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

action=${1:-}
if [ "$#" -gt 0 ]; then
  shift
fi
case "$action" in
  backup|restore|validate) ;;
  -h|--help|help)
    usage_local
    exit 0
    ;;
  '')
    usage_local
    exit 2
    ;;
  *)
    log "error: unknown command: $action"
    usage_local
    exit 2
    ;;
esac
if [ "$#" -gt 1 ]; then
  log "error: too many arguments"
  usage_local
  exit 2
fi

mail_abs=$(normalize_path "$MAIL_VROOT")
dkim_abs=$(normalize_path "$DKIM_DIR")
maps_abs=$(normalize_path "$MAP_DIR")
mail_rel=${mail_abs#/}
dkim_rel=${dkim_abs#/}
maps_rel=${maps_abs#/}

check_backup_sources() {
  [ -d "$mail_abs" ] || die "mail directory not found: $mail_abs"
  [ -d "$dkim_abs" ] || die "DKIM directory not found: $dkim_abs"
  [ -d "$maps_abs" ] || die "sender map directory not found: $maps_abs"
}

tar_backup() {
  check_backup_sources
  log "backing up mail files ($mail_abs), DKIM keys ($dkim_abs) and sender maps ($maps_abs)"
  tar -czf - -C / "$mail_rel" "$dkim_rel" "$maps_rel"
}

validate_listing() {
  awk -v mail_rel="$mail_rel" -v dkim_rel="$dkim_rel" -v maps_rel="$maps_rel" '
    BEGIN { bad = 0; seen_mail = 0; seen_dkim = 0; seen_maps = 0; count = 0 }
    {
      count++
      p = $0
      if (p == "") next
      if (substr(p, 1, 1) == "/" || p ~ /(^|\/)\.\.(\/|$)/) {
        printf "unexpected archive path: %s\n", p > "/dev/stderr"
        bad = 1
        next
      }
      if (p == mail_rel || index(p, mail_rel "/") == 1) seen_mail = 1
      else if (p == dkim_rel || index(p, dkim_rel "/") == 1) seen_dkim = 1
      else if (p == maps_rel || index(p, maps_rel "/") == 1) seen_maps = 1
      else {
        printf "unexpected archive path: %s\n", p > "/dev/stderr"
        bad = 1
      }
    }
    END {
      if (count == 0) {
        print "archive is empty" > "/dev/stderr"
        exit 1
      }
      if (bad || !seen_mail || !seen_dkim || !seen_maps) {
        if (!seen_mail) print "archive is missing mail files" > "/dev/stderr"
        if (!seen_dkim) print "archive is missing DKIM keys" > "/dev/stderr"
        if (!seen_maps) print "archive is missing sender maps" > "/dev/stderr"
        exit 1
      }
    }
  ' "$1"
}

validate_types() {
  LC_ALL=C awk '
    BEGIN { bad = 0; count = 0 }
    {
      count++
      type = substr($0, 1, 1)
      if (type != "-" && type != "d") {
        printf "unsafe archive entry type: %s\n", type > "/dev/stderr"
        bad = 1
      }
    }
    END {
      if (count == 0) {
        print "archive listing is empty" > "/dev/stderr"
        exit 1
      }
      if (bad) exit 1
    }
  ' "$1"
}

validate_archive() {
  source=$1
  if [ "$source" != "-" ] && [ ! -f "$source" ]; then
    log "error: archive not found: $source"
    return 1
  fi
  listing_tmp=$(mktemp "${TMPDIR:-/tmp}/nanomail-archive-list.XXXXXX") || {
    log "error: could not create a temporary file"
    return 1
  }
  if ! tar -tzf "$source" > "$listing_tmp"; then
    rm -f -- "$listing_tmp"
    listing_tmp=
    log "error: not a valid gzip-compressed tar archive: $source"
    return 1
  fi
  if ! validate_listing "$listing_tmp"; then
    rm -f -- "$listing_tmp"
    listing_tmp=
    log "error: archive does not contain the expected NanoMail backup paths"
    return 1
  fi
  if ! LC_ALL=C tar -tvzf "$source" > "$listing_tmp"; then
    rm -f -- "$listing_tmp"
    listing_tmp=
    log "error: could not read the archive file list: $source"
    return 1
  fi
  if ! validate_types "$listing_tmp"; then
    rm -f -- "$listing_tmp"
    listing_tmp=
    log "error: archive contains a symlink or special file"
    return 1
  fi
  rm -f -- "$listing_tmp"
  listing_tmp=
  return 0
}

backup_action() {
  archive=${1:-}
  check_backup_sources
  if [ -z "$archive" ] || [ "$archive" = "-" ]; then
    tar_backup
    return $?
  fi
  backup_tmp="${archive}.tmp.$$"
  if tar_backup > "$backup_tmp"; then
    chmod 600 "$backup_tmp" 2>/dev/null || true
    mv -f -- "$backup_tmp" "$archive"
    backup_tmp=
    log "backup saved to $archive"
  else
    rc=$?
    rm -f -- "$backup_tmp"
    backup_tmp=
    log "error: backup failed"
    return "$rc"
  fi
}

apply_permissions() {
  mkdir -p "$mail_abs" "$dkim_abs" "$maps_abs" "$maps_abs/user"

  chown -R "$MAIL_OWNER" "$mail_abs"
  chmod 700 "$mail_abs"

  chown -R "$DKIM_OWNER" "$dkim_abs"
  chmod 750 "$dkim_abs"
  set +f
  for key in "$dkim_abs"/*.key; do
    [ -f "$key" ] || continue
    chmod 600 "$key"
  done
  set -f
  [ ! -f "$dkim_abs/dkim-value.txt" ] || chmod 644 "$dkim_abs/dkim-value.txt"
  [ ! -f "$dkim_abs/dns-record.txt" ] || chmod 644 "$dkim_abs/dns-record.txt"

  chown -R "$MAP_OWNER" "$maps_abs"
  chmod 711 "$maps_abs"
  for map in blacklist.map whitelist.map; do
    [ ! -f "$maps_abs/$map" ] || chmod 640 "$maps_abs/$map"
  done
  chown -R "$MAP_USER_OWNER" "$maps_abs/user"
  chmod 2750 "$maps_abs/user"
  for map in user-blacklist.map user-greylist.map user-whitelist.map; do
    [ ! -f "$maps_abs/user/$map" ] || chmod 640 "$maps_abs/user/$map"
  done
}

validate_stage() {
  if [ ! -d "$staged_mail" ] || [ ! -d "$staged_dkim" ] || [ ! -d "$staged_maps" ]; then
    log "error: archive did not extract the expected NanoMail directories"
    return 1
  fi
  unsafe=$(find "$stage_tmp" ! -type d ! -type f -print) || {
    log "error: could not inspect the extracted files"
    return 1
  }
  if [ -n "$unsafe" ]; then
    log "error: archive contains a symlink or special file"
    return 1
  fi
  return 0
}

restore_action() {
  source=${1:--}
  archive_file=$source
  if [ "$source" = "-" ]; then
    archive_tmp=$(mktemp "${TMPDIR:-/tmp}/nanomail-restore-archive.XXXXXX") || {
      log "error: could not create a temporary archive file"
      return 1
    }
    if ! cat > "$archive_tmp"; then
      log "error: could not read archive from stdin"
      return 1
    fi
    archive_file=$archive_tmp
  fi
  validate_archive "$archive_file" || return 1
  stage_tmp=$(mktemp -d "${TMPDIR:-/tmp}/nanomail-restore-stage.XXXXXX") || {
    log "error: could not create a staging directory"
    return 1
  }
  staged_mail="$stage_tmp/$mail_rel"
  staged_dkim="$stage_tmp/$dkim_rel"
  staged_maps="$stage_tmp/$maps_rel"
  log "extracting archive into staging directory"
  if ! tar -xzf "$archive_file" -C "$stage_tmp" "$mail_rel" "$dkim_rel" "$maps_rel"; then
    log "error: could not extract backup archive"
    return 1
  fi
  validate_stage || return 1
  stop_services
  log "restoring mail files ($mail_abs), DKIM keys ($dkim_abs) and sender maps ($maps_abs)"
  mkdir -p "$(dirname "$mail_abs")" "$(dirname "$dkim_abs")" "$(dirname "$maps_abs")"
  rm -rf "$mail_abs" "$dkim_abs" "$maps_abs"
  if ! mv "$staged_mail" "$mail_abs"; then
    log "error: could not install restored mail files"
    return 1
  fi
  if ! mv "$staged_dkim" "$dkim_abs"; then
    log "error: could not install restored DKIM keys"
    return 1
  fi
  if ! mv "$staged_maps" "$maps_abs"; then
    log "error: could not install restored sender maps"
    return 1
  fi
  apply_permissions
  start_services
  log "restore complete"
  return 0
}

case "$action" in
  backup)
    backup_action "$@"
    ;;
  restore)
    restore_action "$@"
    ;;
  validate)
    validate_archive "${1:--}"
    ;;
esac
