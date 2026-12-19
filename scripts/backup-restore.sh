#!/bin/sh
# NanoMail backup and restore for the mail filesystem, DKIM keys, sender maps and mailbox owner map.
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

Backup saves mail files, DKIM keys, sender maps and the mailbox owner map (when present) in a gzip-compressed tar archive.
Without ARCHIVE, backup creates nanomail-backup-<timestamp>.tar.gz in the current directory.
Use - to write the backup to stdout, or to read a restore archive from stdin.
Restore replaces the current mail files, DKIM keys, sender maps and the mailbox owner map included in the archive.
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
OWNER_MAP_FILE="${FORGEJO_MAILBOX_MAP:-/var/lib/mailserver/forgejo-mailboxes.json}"
OWNER_MAP_OWNER="${NANOMAIL_OWNER_MAP_OWNER:-}"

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
archive_file=
archive_has_owner_map=0
mail_new_dir=
mail_old_dir=
dkim_new_dir=
dkim_old_dir=
maps_new_dir=
maps_old_dir=
owner_new=
owner_old=
prepared_mail=
prepared_dkim=
prepared_maps=
prepared_owner=
backup_mail=
backup_dkim=
backup_maps=
backup_owner=
mail_old_created=0
mail_new_started=0
dkim_old_created=0
dkim_new_started=0
maps_old_created=0
maps_new_started=0
owner_install_started=0
stage_old_created=0
swap_active=0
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
  if [ "$swap_active" -eq 1 ]; then
    rollback_restore
  fi
  if [ -n "$prepared_mail$prepared_dkim$prepared_maps$prepared_owner" ]; then
    remove_prepared_paths
  fi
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
owner_map_abs=$(normalize_path "$OWNER_MAP_FILE")
mail_rel=${mail_abs#/}
dkim_rel=${dkim_abs#/}
maps_rel=${maps_abs#/}
owner_map_rel=${owner_map_abs#/}
case "$owner_map_abs/" in
  "$mail_abs/"*|"$dkim_abs/"*|"$maps_abs/"*)
    die "FORGEJO_MAILBOX_MAP must be outside the mail, DKIM and sender map directories: $owner_map_abs"
    ;;
esac

check_backup_sources() {
  [ -d "$mail_abs" ] || die "mail directory not found: $mail_abs"
  [ -d "$dkim_abs" ] || die "DKIM directory not found: $dkim_abs"
  [ -d "$maps_abs" ] || die "sender map directory not found: $maps_abs"
  if [ -e "$owner_map_abs" ] || [ -L "$owner_map_abs" ]; then
    if [ -L "$owner_map_abs" ] || [ ! -f "$owner_map_abs" ]; then
      die "mailbox owner map is not a regular file: $owner_map_abs"
    fi
  fi
}

tar_backup() {
  check_backup_sources
  if [ -f "$owner_map_abs" ]; then
    log "backing up mail files ($mail_abs), DKIM keys ($dkim_abs), sender maps ($maps_abs) and mailbox owner map ($owner_map_abs)"
    tar -czf - -C / "$mail_rel" "$dkim_rel" "$maps_rel" "$owner_map_rel"
  else
    log "backing up mail files ($mail_abs), DKIM keys ($dkim_abs) and sender maps ($maps_abs); mailbox owner map not found at $owner_map_abs"
    tar -czf - -C / "$mail_rel" "$dkim_rel" "$maps_rel"
  fi
}

validate_listing() {
  awk -v mail_rel="$mail_rel" -v dkim_rel="$dkim_rel" -v maps_rel="$maps_rel" -v owner_map_rel="$owner_map_rel" '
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
      if (p == owner_map_rel) next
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
  archive_has_owner_map=0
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
  if awk -v target="$owner_map_rel" '$0 == target { found = 1 } END { exit(found ? 0 : 1) }' "$listing_tmp"; then
    archive_has_owner_map=1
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

prepare_archive_source() {
  source=$1
  archive_file=$source
  if [ "$source" = "-" ]; then
    archive_tmp=$(mktemp "${TMPDIR:-/tmp}/nanomail-archive.XXXXXX") || {
      log "error: could not create a temporary archive file"
      return 1
    }
    if ! cat > "$archive_tmp"; then
      rm -f -- "$archive_tmp"
      archive_tmp=
      log "error: could not read archive from stdin"
      return 1
    fi
    archive_file=$archive_tmp
  elif [ ! -f "$source" ]; then
    log "error: archive not found: $source"
    return 1
  fi
  return 0
}

validate_action() {
  prepare_archive_source "${1:--}" || return 1
  validate_archive "$archive_file"
}

apply_dataset_permissions() {
  mail_dir=$1
  dkim_dir=$2
  maps_dir=$3

  mkdir -p "$mail_dir" "$dkim_dir" "$maps_dir" "$maps_dir/user" || return 1

  chown -R "$MAIL_OWNER" "$mail_dir" || return 1
  chmod 700 "$mail_dir" || return 1

  chown -R "$DKIM_OWNER" "$dkim_dir" || return 1
  chmod 750 "$dkim_dir" || return 1
  set +f
  for key in "$dkim_dir"/*.key; do
    if [ -f "$key" ]; then
      chmod 600 "$key" || { set -f; return 1; }
    fi
  done
  set -f
  if [ -f "$dkim_dir/dkim-value.txt" ]; then
    chmod 644 "$dkim_dir/dkim-value.txt" || return 1
  fi
  if [ -f "$dkim_dir/dns-record.txt" ]; then
    chmod 644 "$dkim_dir/dns-record.txt" || return 1
  fi

  chown -R "$MAP_OWNER" "$maps_dir" || return 1
  chmod 711 "$maps_dir" || return 1
  for map in blacklist.map whitelist.map; do
    if [ -f "$maps_dir/$map" ]; then
      chmod 640 "$maps_dir/$map" || return 1
    fi
  done
  chown -R "$MAP_USER_OWNER" "$maps_dir/user" || return 1
  chmod 2750 "$maps_dir/user" || return 1
  for map in user-blacklist.map user-greylist.map user-whitelist.map; do
    if [ -f "$maps_dir/user/$map" ]; then
      chmod 640 "$maps_dir/user/$map" || return 1
    fi
  done
  return 0
}

apply_owner_map_permissions() {
  owner_map=$1
  [ -n "$owner_map" ] || return 0
  if [ -n "$OWNER_MAP_OWNER" ]; then
    chown "$OWNER_MAP_OWNER" "$owner_map" || return 1
  fi
  chmod 644 "$owner_map" || return 1
  return 0
}

set_target_permissions() {
  chown "$MAIL_OWNER" "$mail_abs" || return 1
  chmod 700 "$mail_abs" || return 1
  chown "$DKIM_OWNER" "$dkim_abs" || return 1
  chmod 750 "$dkim_abs" || return 1
  chown "$MAP_OWNER" "$maps_abs" || return 1
  chmod 711 "$maps_abs" || return 1
  return 0
}

validate_stage() {
  if [ ! -d "$staged_mail" ] || [ ! -d "$staged_dkim" ] || [ ! -d "$staged_maps" ]; then
    log "error: archive did not extract the expected NanoMail directories"
    return 1
  fi
  if [ "$archive_has_owner_map" -eq 1 ]; then
    if [ ! -f "$staged_owner" ] || [ -L "$staged_owner" ]; then
      log "error: archive did not extract a regular mailbox owner map file"
      return 1
    fi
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

remove_prepared_paths() {
  for p in "$prepared_mail" "$prepared_dkim" "$prepared_maps" "$prepared_owner"; do
    [ -n "$p" ] || continue
    if [ -e "$p" ] || [ -L "$p" ]; then
      rm -rf -- "$p" 2>/dev/null || true
    fi
  done
  prepared_mail=
  prepared_dkim=
  prepared_maps=
  prepared_owner=
}

prepare_restore_dir() {
  target=$1
  staged=$2
  new_dir=$3
  old_dir=$4
  label=$5
  prepared_path=
  if [ -L "$target" ]; then
    log "error: restore target is a symlink: $target"
    return 1
  fi
  if [ -e "$target" ] && [ ! -d "$target" ]; then
    log "error: restore target is not a directory: $target"
    return 1
  fi
  if ! mkdir -p "$target"; then
    log "error: could not create restore target directory: $target"
    return 1
  fi
  if [ -e "$new_dir" ] || [ -L "$new_dir" ] || [ -e "$old_dir" ] || [ -L "$old_dir" ]; then
    log "error: temporary restore path already exists in $target"
    return 1
  fi
  if [ ! -d "$staged" ]; then
    log "error: archive did not extract the expected $label directory"
    return 1
  fi
  if ! mv -- "$staged" "$new_dir"; then
    rm -rf -- "$new_dir" 2>/dev/null || true
    log "error: could not stage restored $label in $target"
    return 1
  fi
  prepared_path=$new_dir
  return 0
}

prepare_restore_owner_file() {
  target=$1
  staged=$2
  new_path=$3
  backup_path=$4
  prepared_path=
  parent=$(dirname "$target")
  if ! mkdir -p "$parent"; then
    log "error: could not create parent directory for restored mailbox owner map: $parent"
    return 1
  fi
  if [ -e "$new_path" ] || [ -L "$new_path" ] || [ -e "$backup_path" ] || [ -L "$backup_path" ]; then
    log "error: temporary restore path already exists next to $target"
    return 1
  fi
  if [ ! -f "$staged" ] || [ -L "$staged" ]; then
    log "error: archive did not extract a regular mailbox owner map file"
    return 1
  fi
  if ! mv -- "$staged" "$new_path"; then
    rm -f -- "$new_path" 2>/dev/null || true
    log "error: could not stage restored mailbox owner map"
    return 1
  fi
  prepared_path=$new_path
  return 0
}

move_dir_entries() {
  src=$1
  dest=$2
  skip1=$3
  skip2=$4
  set +f
  for entry in "$src"/* "$src"/.[!.]* "$src"/..?*; do
    if [ ! -e "$entry" ] && [ ! -L "$entry" ]; then
      continue
    fi
    name=${entry##*/}
    if [ -n "$skip1" ] && [ "$name" = "$skip1" ]; then
      continue
    fi
    if [ -n "$skip2" ] && [ "$name" = "$skip2" ]; then
      continue
    fi
    if ! mv -- "$entry" "$dest/"; then
      set -f
      return 1
    fi
  done
  set -f
  return 0
}

clear_dir_entries() {
  dir=$1
  skip1=$2
  skip2=$3
  set +f
  for entry in "$dir"/* "$dir"/.[!.]* "$dir"/..?*; do
    if [ ! -e "$entry" ] && [ ! -L "$entry" ]; then
      continue
    fi
    name=${entry##*/}
    if [ -n "$skip1" ] && [ "$name" = "$skip1" ]; then
      continue
    fi
    if [ -n "$skip2" ] && [ "$name" = "$skip2" ]; then
      continue
    fi
    if ! rm -rf -- "$entry"; then
      set -f
      return 1
    fi
  done
  set -f
  return 0
}

stage_dir_swap() {
  target=$1
  new_dir=$2
  old_dir=$3
  label=$4
  stage_old_created=0
  old_name=${old_dir##*/}
  new_name=${new_dir##*/}
  if [ ! -d "$new_dir" ]; then
    log "error: staged $label directory is missing"
    return 1
  fi
  if [ -e "$old_dir" ] || [ -L "$old_dir" ]; then
    log "error: temporary restore backup path already exists: $old_dir"
    return 1
  fi
  if ! mkdir -- "$old_dir"; then
    log "error: could not create a backup directory for current $label"
    return 1
  fi
  stage_old_created=1
  if ! move_dir_entries "$target" "$old_dir" "$new_name" "$old_name"; then
    log "error: could not move current $label aside"
    return 1
  fi
  return 0
}

rollback_item() {
  target=$1
  backup=$2
  install_started=$3
  if [ -n "$backup" ] && { [ -e "$backup" ] || [ -L "$backup" ]; }; then
    if [ -e "$target" ] || [ -L "$target" ]; then
      if ! rm -rf -- "$target"; then
        log "error: rollback could not remove restored data at $target"
        return 1
      fi
    fi
    if ! mv -- "$backup" "$target"; then
      log "error: rollback could not restore previous data from $backup to $target"
      return 1
    fi
  elif [ "$install_started" -eq 1 ]; then
    if [ -e "$target" ] || [ -L "$target" ]; then
      if ! rm -rf -- "$target"; then
        log "error: rollback could not remove restored data at $target"
        return 1
      fi
    fi
  fi
  return 0
}

rollback_dir_item() {
  target=$1
  new_dir=$2
  old_dir=$3
  old_created=$4
  new_started=$5
  label=$6
  old_name=${old_dir##*/}
  new_name=${new_dir##*/}

  if [ "$old_created" -eq 0 ]; then
    if [ -e "$new_dir" ] || [ -L "$new_dir" ]; then
      rm -rf -- "$new_dir" 2>/dev/null || log "warning: could not remove temporary restore data at $new_dir"
    fi
    return 0
  fi

  if [ ! -d "$old_dir" ]; then
    if [ "$new_started" -eq 1 ]; then
      log "error: rollback could not find previous $label in $old_dir"
      return 1
    fi
    if [ -e "$new_dir" ] || [ -L "$new_dir" ]; then
      rm -rf -- "$new_dir" 2>/dev/null || log "warning: could not remove temporary restore data at $new_dir"
    fi
    return 0
  fi

  if [ "$new_started" -eq 1 ]; then
    if ! clear_dir_entries "$target" "$old_name" "$new_name"; then
      log "error: rollback could not remove restored $label from $target"
      return 1
    fi
  fi

  if ! move_dir_entries "$old_dir" "$target" "" ""; then
    log "error: rollback could not restore previous $label; old data remains in $old_dir"
    return 1
  fi

  if [ -e "$new_dir" ] || [ -L "$new_dir" ]; then
    rm -rf -- "$new_dir" 2>/dev/null || log "warning: could not remove temporary restore data at $new_dir"
  fi
  if ! rm -rf -- "$old_dir"; then
    log "warning: rollback could not remove empty backup directory $old_dir"
  fi
  return 0
}

rollback_restore() {
  swap_active=0
  log "restore failed; rolling back to the previous data"
  rollback_failed=0
  rollback_item "$owner_map_abs" "$backup_owner" "$owner_install_started" || rollback_failed=1
  rollback_dir_item "$maps_abs" "$maps_new_dir" "$maps_old_dir" "$maps_old_created" "$maps_new_started" "sender maps" || rollback_failed=1
  rollback_dir_item "$dkim_abs" "$dkim_new_dir" "$dkim_old_dir" "$dkim_old_created" "$dkim_new_started" "DKIM keys" || rollback_failed=1
  rollback_dir_item "$mail_abs" "$mail_new_dir" "$mail_old_dir" "$mail_old_created" "$mail_new_started" "mail files" || rollback_failed=1
  remove_prepared_paths
  if [ "$rollback_failed" -eq 0 ]; then
    backup_mail=
    backup_dkim=
    backup_maps=
    backup_owner=
    mail_old_created=0
    mail_new_started=0
    dkim_old_created=0
    dkim_new_started=0
    maps_old_created=0
    maps_new_started=0
    owner_install_started=0
    log "previous data restored after failed swap"
  else
    log "warning: rollback was incomplete; old data is kept in the restore backup paths"
  fi
  return 0
}

remove_restore_backup() {
  path=$1
  [ -n "$path" ] || return 0
  if [ -e "$path" ] || [ -L "$path" ]; then
    if ! rm -rf -- "$path"; then
      log "warning: could not remove old restore backup: $path"
      return 1
    fi
  fi
  return 0
}

restore_action() {
  prepare_archive_source "${1:--}" || return 1
  validate_archive "$archive_file" || return 1
  stage_tmp=$(mktemp -d "${TMPDIR:-/tmp}/nanomail-restore-stage.XXXXXX") || {
    log "error: could not create a staging directory"
    return 1
  }
  staged_mail="$stage_tmp/$mail_rel"
  staged_dkim="$stage_tmp/$dkim_rel"
  staged_maps="$stage_tmp/$maps_rel"
  staged_owner="$stage_tmp/$owner_map_rel"
  log "extracting archive into staging directory"
  if [ "$archive_has_owner_map" -eq 1 ]; then
    if ! tar -xzf "$archive_file" -C "$stage_tmp" "$mail_rel" "$dkim_rel" "$maps_rel" "$owner_map_rel"; then
      log "error: could not extract backup archive"
      return 1
    fi
  else
    if ! tar -xzf "$archive_file" -C "$stage_tmp" "$mail_rel" "$dkim_rel" "$maps_rel"; then
      log "error: could not extract backup archive"
      return 1
    fi
  fi
  validate_stage || return 1

  dir_new_name=".nanomail-restore-new.$$"
  dir_old_name=".nanomail-restore-old.$$"
  mail_new_dir="${mail_abs}/${dir_new_name}"
  mail_old_dir="${mail_abs}/${dir_old_name}"
  dkim_new_dir="${dkim_abs}/${dir_new_name}"
  dkim_old_dir="${dkim_abs}/${dir_old_name}"
  maps_new_dir="${maps_abs}/${dir_new_name}"
  maps_old_dir="${maps_abs}/${dir_old_name}"
  owner_new="${owner_map_abs}.nanomail-restore-new.$$"
  owner_old="${owner_map_abs}.nanomail-restore-old.$$"
  backup_mail=$mail_old_dir
  backup_dkim=$dkim_old_dir
  backup_maps=$maps_old_dir

  log "preparing staged data for the restore"
  prepare_restore_dir "$mail_abs" "$staged_mail" "$mail_new_dir" "$mail_old_dir" "mail files" || return 1
  prepared_mail=$prepared_path
  prepare_restore_dir "$dkim_abs" "$staged_dkim" "$dkim_new_dir" "$dkim_old_dir" "DKIM keys" || return 1
  prepared_dkim=$prepared_path
  prepare_restore_dir "$maps_abs" "$staged_maps" "$maps_new_dir" "$maps_old_dir" "sender maps" || return 1
  prepared_maps=$prepared_path
  if [ "$archive_has_owner_map" -eq 1 ]; then
    prepare_restore_owner_file "$owner_map_abs" "$staged_owner" "$owner_new" "$owner_old" || return 1
    prepared_owner=$prepared_path
    backup_owner=$owner_old
  fi

  if ! apply_dataset_permissions "$prepared_mail" "$prepared_dkim" "$prepared_maps"; then
    log "error: could not set permissions on restored data"
    return 1
  fi
  if [ -n "$prepared_owner" ] && ! apply_owner_map_permissions "$prepared_owner"; then
    log "error: could not set permissions on restored mailbox owner map"
    return 1
  fi

  stop_services
  if [ "$archive_has_owner_map" -eq 1 ]; then
    log "restoring mail files ($mail_abs), DKIM keys ($dkim_abs), sender maps ($maps_abs) and mailbox owner map ($owner_map_abs)"
  else
    log "restoring mail files ($mail_abs), DKIM keys ($dkim_abs) and sender maps ($maps_abs)"
  fi

  swap_active=1

  stage_failed=0
  stage_dir_swap "$mail_abs" "$mail_new_dir" "$mail_old_dir" "mail files" || stage_failed=1
  mail_old_created=$stage_old_created
  if [ "$stage_failed" -ne 0 ]; then
    rollback_restore
    return 1
  fi
  mail_new_started=1
  if ! move_dir_entries "$mail_new_dir" "$mail_abs" "$dir_old_name" "$dir_new_name"; then
    log "error: could not install restored mail files"
    rollback_restore
    return 1
  fi

  stage_failed=0
  stage_dir_swap "$dkim_abs" "$dkim_new_dir" "$dkim_old_dir" "DKIM keys" || stage_failed=1
  dkim_old_created=$stage_old_created
  if [ "$stage_failed" -ne 0 ]; then
    rollback_restore
    return 1
  fi
  dkim_new_started=1
  if ! move_dir_entries "$dkim_new_dir" "$dkim_abs" "$dir_old_name" "$dir_new_name"; then
    log "error: could not install restored DKIM keys"
    rollback_restore
    return 1
  fi

  stage_failed=0
  stage_dir_swap "$maps_abs" "$maps_new_dir" "$maps_old_dir" "sender maps" || stage_failed=1
  maps_old_created=$stage_old_created
  if [ "$stage_failed" -ne 0 ]; then
    rollback_restore
    return 1
  fi
  maps_new_started=1
  if ! move_dir_entries "$maps_new_dir" "$maps_abs" "$dir_old_name" "$dir_new_name"; then
    log "error: could not install restored sender maps"
    rollback_restore
    return 1
  fi

  if [ "$archive_has_owner_map" -eq 1 ]; then
    if [ -e "$owner_old" ] || [ -L "$owner_old" ]; then
      log "error: temporary restore backup path already exists: $owner_old"
      rollback_restore
      return 1
    fi
    if [ -e "$owner_map_abs" ] || [ -L "$owner_map_abs" ]; then
      if ! mv -- "$owner_map_abs" "$owner_old"; then
        log "error: could not move current mailbox owner map aside"
        rollback_restore
        return 1
      fi
    fi
    owner_install_started=1
    if ! mv -- "$owner_new" "$owner_map_abs"; then
      log "error: could not install restored mailbox owner map"
      rollback_restore
      return 1
    fi
  fi

  if ! set_target_permissions; then
    log "error: could not set permissions on restore target directories"
    rollback_restore
    return 1
  fi

  swap_active=0
  remove_restore_backup "$backup_owner" || true
  remove_restore_backup "$backup_maps" || true
  remove_restore_backup "$backup_dkim" || true
  remove_restore_backup "$backup_mail" || true
  backup_owner=
  backup_maps=
  backup_dkim=
  backup_mail=
  remove_prepared_paths
  mail_old_created=0
  mail_new_started=0
  dkim_old_created=0
  dkim_new_started=0
  maps_old_created=0
  maps_new_started=0
  owner_install_started=0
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
    validate_action "$@"
    ;;
esac
