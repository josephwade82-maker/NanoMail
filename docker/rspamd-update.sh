#!/bin/sh
# Keeps the local RSPAMD sender blacklist/whitelist maps up to date.
# RSPAMD's own RBL and SURBL maps (maps.rspamd.com) refresh over HTTP by
# themselves, and greylist entries in Redis expire automatically.
set -eu
set -f
umask 027

log() { printf '[rspamd-update] %s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*"; }

MAP_DIR=/var/lib/rspamd-maps
BLACKLIST_URLS="${RSPAMD_BLACKLIST_URLS:-}"
WHITELIST_URLS="${RSPAMD_WHITELIST_URLS:-}"
INTERVAL="${RSPAMD_UPDATE_INTERVAL:-21600}"
case "$INTERVAL" in ''|*[!0-9]*) INTERVAL=21600 ;; esac
[ "$INTERVAL" -ge 60 ] || INTERVAL=60
MAX_BYTES="${RSPAMD_MAP_MAX_BYTES:-5242880}"

mkdir -p "$MAP_DIR"
for map in blacklist whitelist; do
  [ -f "$MAP_DIR/$map.map" ] || printf '# Auto-updated sender domain %s\n' "$map" > "$MAP_DIR/$map.map"
done

fetch_list() {
  target=$1
  urls=$2
  label=$3
  tmp="$target.tmp"
  count=0

  if [ -z "$urls" ]; then
    log "no $label source URLs configured; keeping current map"
    return 0
  fi

  : > "$tmp"
  chmod 640 "$tmp"
  for url in $(printf '%s' "$urls" | tr ',' ' '); do
    [ -n "$url" ] || continue
    chunk="$tmp.part"
    if wget -q -T 30 -O "$chunk" "$url"; then
      size=$(wc -c < "$chunk" | tr -d ' ')
      if [ "$size" -gt 0 ] && [ "$size" -le "$MAX_BYTES" ]; then
        cat "$chunk" >> "$tmp"
        printf '\n' >> "$tmp"
        count=$((count + 1))
        log "fetched $label source: $url ($size bytes)"
      else
        log "discarded $label source with bad size $size: $url"
      fi
    else
      log "failed to fetch $label source: $url"
    fi
    rm -f "$chunk"
  done

  if [ "$count" -gt 0 ]; then
    if cmp -s "$tmp" "$target"; then
      rm -f "$tmp"
      log "$label map is already up to date"
    else
      mv "$tmp" "$target"
      log "updated $label map from $count source(s)"
    fi
  else
    rm -f "$tmp"
    log "no $label sources fetched; keeping previous map"
  fi
}

while :; do
  fetch_list "$MAP_DIR/blacklist.map" "$BLACKLIST_URLS" blacklist
  fetch_list "$MAP_DIR/whitelist.map" "$WHITELIST_URLS" whitelist
  sleep "$INTERVAL"
done
