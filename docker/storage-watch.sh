#!/bin/sh
# Logs a warning when free space on the mail filesystem is low.
# Runs under supervisord. Use --once to run one check and exit.
set -eu
set -f

log() { printf '[storage-watch] %s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*"; }

MAIL_MOUNT="${MAIL_MOUNT:-/var/mail}"
THRESHOLD_PERCENT="${MAIL_LOW_SPACE_PERCENT:-10}"
INTERVAL="${MAIL_SPACE_CHECK_INTERVAL:-300}"

case "$THRESHOLD_PERCENT" in ''|*[!0-9]*) THRESHOLD_PERCENT=10 ;; esac
if [ "$THRESHOLD_PERCENT" -lt 1 ] || [ "$THRESHOLD_PERCENT" -gt 99 ]; then
  THRESHOLD_PERCENT=10
fi
case "$INTERVAL" in ''|*[!0-9]*) INTERVAL=300 ;; esac
[ "$INTERVAL" -ge 1 ] || INTERVAL=300

warned=0

format_kb() {
  awk -v kb="$1" 'BEGIN {
    if (kb >= 1073741824) printf "%.1f TiB", kb / 1073741824
    else if (kb >= 1048576) printf "%.1f GiB", kb / 1048576
    else if (kb >= 1024) printf "%.1f MiB", kb / 1024
    else printf "%d KiB", kb
  }'
}

check_space() {
  if ! df_output=$(df -Pk "$MAIL_MOUNT" 2>/dev/null); then
    log "warning: could not read free space on $MAIL_MOUNT"
    return 1
  fi
  total_kb=$(printf '%s\n' "$df_output" | awk 'NR == 2 { print $2 }')
  avail_kb=$(printf '%s\n' "$df_output" | awk 'NR == 2 { print $4 }')
  case "$total_kb:$avail_kb" in
    *[!0-9:]*|:*|*:)
      log "warning: could not read free space on $MAIL_MOUNT"
      return 1
      ;;
  esac
  if [ "$total_kb" -le 0 ]; then
    log "warning: could not read free space on $MAIL_MOUNT"
    return 1
  fi

  free_percent=$(awk -v a="$avail_kb" -v t="$total_kb" 'BEGIN { printf "%.1f", (a * 100) / t }')
  low=$(awk -v a="$avail_kb" -v t="$total_kb" -v th="$THRESHOLD_PERCENT" 'BEGIN { print (a * 100 <= t * th) ? 1 : 0 }')
  free_h=$(format_kb "$avail_kb")
  total_h=$(format_kb "$total_kb")

  if [ "$low" -eq 1 ]; then
    log "warning: low free space on $MAIL_MOUNT: $free_h free of $total_h (${free_percent}% free; threshold ${THRESHOLD_PERCENT}%)"
    warned=1
  elif [ "$warned" -eq 1 ]; then
    log "free space recovered on $MAIL_MOUNT: $free_h free of $total_h (${free_percent}% free)"
    warned=0
  fi
  return 0
}

if [ "${1:-}" = "--once" ]; then
  check_space
  exit $?
fi

log "watching $MAIL_MOUNT: warning when free space is at or below ${THRESHOLD_PERCENT}% (check every ${INTERVAL}s)"
while :; do
  check_space || true
  sleep "$INTERVAL"
done
