#!/bin/sh
# NanoMail entrypoint: prepares storage, OpenSMTPD tables, TLS, RSPAMD and starts supervisor.
set -eu
set -f
umask 022

log() { printf '[entrypoint] %s\n' "$*"; }

MAIL_DOMAIN="${MAIL_DOMAIN:-example.com}"
MAIL_DOMAIN=$(printf '%s' "$MAIL_DOMAIN" | tr '[:upper:]' '[:lower:]')
MAIL_HOSTNAME="${MAIL_HOSTNAME:-mail.$MAIL_DOMAIN}"
case "$MAIL_DOMAIN" in
  ''|*[!a-z0-9.-]*|.*|*.)
    log "Invalid MAIL_DOMAIN: $MAIL_DOMAIN"
    exit 1
    ;;
esac
case "$MAIL_HOSTNAME" in
  ''|*[!A-Za-z0-9.-]*|.*|*.)
    log "Invalid MAIL_HOSTNAME: $MAIL_HOSTNAME"
    exit 1
    ;;
esac
MAIL_USERS="${MAIL_USERS:-postmaster}"
SMTP_AUTH_USERS="${SMTP_AUTH_USERS:-}"
MAIL_STORAGE_SIZE="${MAIL_STORAGE_SIZE:-5G}"
MAIL_IMAGE="${MAIL_IMAGE:-/var/lib/mailserver/mail.img}"
MAIL_MOUNT="${MAIL_MOUNT:-/var/mail}"
export MAIL_DOMAIN MAIL_HOSTNAME MAIL_USERS

# Loop device nodes for mount -o loop. The compose file allows only the
# loop-control char device (10:237) and loop block devices (major 7) through
# the device cgroup. CAP_MKNOD (a default Docker capability) creates the nodes.
LOOP_DEVICES=128
prepare_loop_devices() {
  [ -e /dev/loop-control ] || mknod /dev/loop-control c 10 237
  chmod 600 /dev/loop-control
  i=0
  while [ "$i" -lt "$LOOP_DEVICES" ]; do
    [ -e "/dev/loop$i" ] || mknod "/dev/loop$i" b 7 "$i"
    chmod 600 "/dev/loop$i"
    i=$((i + 1))
  done
}

remove_loop_devices() {
  rm -f /dev/loop-control
  i=0
  while [ "$i" -lt "$LOOP_DEVICES" ]; do
    rm -f "/dev/loop$i"
    i=$((i + 1))
  done
}

# ---------------------------------------------------------------------------
# 1. Mail storage: a dedicated ext4 filesystem of MAIL_STORAGE_SIZE (5 GB).
#    The image file lives on the persistent mailstore volume.
# ---------------------------------------------------------------------------
mkdir -p "$(dirname "$MAIL_IMAGE")" "$MAIL_MOUNT"
if ! grep -qs " $MAIL_MOUNT " /proc/mounts; then
  prepare_loop_devices
  if [ ! -f "$MAIL_IMAGE" ]; then
    log "Creating ${MAIL_STORAGE_SIZE} mail filesystem image at $MAIL_IMAGE"
    truncate -s "$MAIL_STORAGE_SIZE" "$MAIL_IMAGE"
    chmod 600 "$MAIL_IMAGE"
    mkfs.ext4 -F -q -L mailstore "$MAIL_IMAGE"
  fi
  chmod 600 "$MAIL_IMAGE"
  log "Mounting mail filesystem at $MAIL_MOUNT"
  mount -o loop,rw,noatime "$MAIL_IMAGE" "$MAIL_MOUNT"
  # The mount no longer needs the loop device nodes. Remove them so the
  # long-running services see no loop block devices.
  remove_loop_devices
fi
MAIL_VROOT="$MAIL_MOUNT/vmail"
mkdir -p "$MAIL_VROOT"
chown vmail:vmail "$MAIL_VROOT"
chmod 700 "$MAIL_VROOT"

# ---------------------------------------------------------------------------
# 2. TLS: keep existing or mounted certs, otherwise generate a temporary
#    self-signed fallback. The tls-acme service replaces only the fallback
#    with an ACME certificate; mounted or external certificates take
#    precedence and are never overwritten.
# ---------------------------------------------------------------------------
TLS_DIR=/etc/smtpd/tls
CERT_STATE_FILE="$TLS_DIR/.nanomail-cert-state"
mkdir -p "$TLS_DIR"
if [ ! -s "$TLS_DIR/fullchain.pem" ] || [ ! -s "$TLS_DIR/key.pem" ]; then
  log "Generating temporary self-signed TLS certificate for $MAIL_HOSTNAME"
  openssl req -x509 -newkey rsa:2048 -nodes -days 3650 \
    -keyout "$TLS_DIR/key.pem" -out "$TLS_DIR/fullchain.pem" \
    -subj "/CN=$MAIL_HOSTNAME" -addext "subjectAltName=DNS:$MAIL_HOSTNAME" >/dev/null 2>&1
  fallback_hash=$(sha256sum "$TLS_DIR/fullchain.pem" | awk '{ print $1 }')
  printf 'self-signed %s\n' "$fallback_hash" > "$CERT_STATE_FILE"
  chmod 644 "$CERT_STATE_FILE" 2>/dev/null || true
else
  log "Keeping existing TLS certificate and key in $TLS_DIR"
fi
# Mounted certificate files can be read-only, so permission fixes are best effort.
chmod 640 "$TLS_DIR/key.pem" 2>/dev/null || true
chmod 644 "$TLS_DIR/fullchain.pem" 2>/dev/null || true
chgrp smtpd "$TLS_DIR/key.pem" 2>/dev/null || true
ACME_HOME="${ACME_HOME:-/var/lib/acme}"
mkdir -p "$ACME_HOME"
chmod 700 "$ACME_HOME"

# ---------------------------------------------------------------------------
# 3. OpenSMTPD tables and Maildir directories.
# ---------------------------------------------------------------------------
mkdir -p /etc/smtpd
printf '%s\n' "$MAIL_DOMAIN" > /etc/smtpd/vdomains
: > /etc/smtpd/vusers

oldIFS=$IFS
IFS=,
for raw_user in $MAIL_USERS; do
  user=$(printf '%s' "$raw_user" | tr -d '[:space:]' | tr '[:upper:]' '[:lower:]')
  [ -n "$user" ] || continue
  case "$user" in
    [a-z0-9]*) ;;
    *)
      log "Skipping invalid mail user: $user"
      continue
      ;;
  esac
  case "$user" in
    *[!a-z0-9._-]*)
      log "Skipping invalid mail user: $user"
      continue
      ;;
  esac
  if [ "${#user}" -gt 64 ]; then
    log "Skipping invalid mail user: $user"
    continue
  fi
  printf '%s@%s\tvmail\n' "$user" "$MAIL_DOMAIN" >> /etc/smtpd/vusers
  for box in "" ".Sent" ".Junk"; do
    for sub in tmp new cur; do
      mkdir -p "$MAIL_VROOT/$user/$box/$sub"
    done
  done
  chown -R vmail:vmail "$MAIL_VROOT/$user"
done
IFS=$oldIFS
log "Mail users for @$MAIL_DOMAIN: $(wc -l < /etc/smtpd/vusers | tr -d ' ')"

# Credentials for SMTP submission (port 587/465). Format: address:password,...
: > /etc/smtpd/creds
oldIFS=$IFS
IFS=,
for pair in $SMTP_AUTH_USERS; do
  case "$pair" in
    *:*) ;;
    *) continue ;;
  esac
  addr=$(printf '%s' "${pair%%:*}" | tr -d '[:space:]')
  pass=${pair#*:}
  [ -n "$addr" ] || continue
  if [ -z "$pass" ]; then
    log "Skipping SMTP auth user without a password: $addr"
    continue
  fi
  hash=$(openssl passwd -6 -- "$pass")
  printf '%s %s\n' "$addr" "$hash" >> /etc/smtpd/creds
done
IFS=$oldIFS
if [ ! -s /etc/smtpd/creds ]; then
  # Keep the auth table non-empty when no SMTP client users are configured.
  placeholder=$(openssl passwd -6 "$(head -c 24 /dev/urandom | base64 | tr -d '\n')")
  printf 'disabled@%s %s\n' "$MAIL_DOMAIN" "$placeholder" >> /etc/smtpd/creds
fi

sed "s|__MAIL_HOSTNAME__|$MAIL_HOSTNAME|g" \
  /etc/smtpd/smtpd.conf.template > /etc/smtpd/smtpd.conf
chmod 644 /etc/smtpd/smtpd.conf /etc/smtpd/vdomains /etc/smtpd/vusers
chmod 640 /etc/smtpd/creds
chgrp smtpd /etc/smtpd/creds

# SMTP_AUTH_USERS contains plaintext passwords. The hashed credentials table
# is written, so remove it before supervisord starts any service.
unset SMTP_AUTH_USERS

# ---------------------------------------------------------------------------
# 4. RSPAMD data: Redis dir, local maps and DKIM key.
# ---------------------------------------------------------------------------
MAP_DIR=/var/lib/rspamd-maps
mkdir -p /run/rspamd "$MAP_DIR/user" /var/lib/rspamd/dkim /var/lib/redis
chown rspamd:rspamd /run/rspamd
chmod 750 /run/rspamd
for map in blacklist whitelist; do
  f="$MAP_DIR/$map.map"
  if [ ! -f "$f" ]; then
    printf '# Auto-updated sender domain %s. One domain per line.\n' "$map" > "$f"
  fi
done
for map in user-blacklist user-greylist user-whitelist; do
  old="$MAP_DIR/$map.map"
  f="$MAP_DIR/user/$map.map"
  if [ -f "$old" ]; then
    if [ ! -f "$f" ]; then
      mv "$old" "$f"
    else
      rm -f "$old"
    fi
  fi
  if [ ! -f "$f" ]; then
    printf '# User-managed sender list (%s). Format: mailbox@domain|sender@domain, one entry per line.\n' "$map" > "$f"
  fi
done

log "Migrating legacy sender-list entries to per-mailbox entries"
if ! MAILDIR_ROOT="$MAIL_VROOT" SENDER_LISTS_DIR="$MAP_DIR/user" MAIL_DOMAIN="$MAIL_DOMAIN" \
  MAIL_USERS="$MAIL_USERS" MAIL_VUSERS_FILE=/etc/smtpd/vusers \
  node /usr/local/bin/migrate-sender-lists.mjs; then
  log "Sender-list migration failed"
  exit 1
fi

# DKIM key for outgoing mail (selector "mail", 2048-bit RSA).
DKIM_SELECTOR=mail
DKIM_DIR=/var/lib/rspamd/dkim
DKIM_KEY="$DKIM_DIR/$MAIL_DOMAIN.$DKIM_SELECTOR.key"
DKIM_VALUE="$DKIM_DIR/dkim-value.txt"
DKIM_RECORD="$DKIM_DIR/dns-record.txt"
new_dkim_key=0
if [ ! -s "$DKIM_KEY" ]; then
  log "Generating DKIM key for $MAIL_DOMAIN (selector $DKIM_SELECTOR)"
  openssl genrsa -out "$DKIM_KEY" 2048 >/dev/null 2>&1
  new_dkim_key=1
fi
chmod 600 "$DKIM_KEY"
if [ "$new_dkim_key" = 1 ] || [ ! -s "$DKIM_VALUE" ] || [ ! -s "$DKIM_RECORD" ]; then
  dkim_pub=$(openssl rsa -in "$DKIM_KEY" -pubout -outform DER 2>/dev/null | base64 | tr -d '\n')
  dkim_value="v=DKIM1; k=rsa; p=$dkim_pub"
  printf '%s' "$dkim_value" > "$DKIM_VALUE"
  {
    printf '%s._domainkey.%s. IN TXT' "$DKIM_SELECTOR" "$MAIL_DOMAIN"
    printf '%s' "$dkim_value" | awk '{ for (i = 1; i <= length($0); i += 255) printf " \"%s\"", substr($0, i, 255); printf "\n" }'
  } > "$DKIM_RECORD"
fi
chmod 644 "$DKIM_VALUE" "$DKIM_RECORD"
chown -R rspamd:rspamd /var/lib/rspamd "$MAP_DIR"
# RSPAMD state stays private to rspamd. The separate maps directory holds only
# map files; vmail owns its user/ subdirectory (setgid rspamd so new files are
# group-readable by RSPAMD), so the webmail cannot reach RSPAMD state or the
# auto-updated maps.
chmod 750 /var/lib/rspamd /var/lib/rspamd/dkim
chown -R vmail:rspamd "$MAP_DIR/user"
chmod 711 "$MAP_DIR"
chmod 640 "$MAP_DIR/blacklist.map" "$MAP_DIR/whitelist.map"
chmod 2750 "$MAP_DIR/user"
chmod 640 "$MAP_DIR/user/user-blacklist.map" \
  "$MAP_DIR/user/user-greylist.map" "$MAP_DIR/user/user-whitelist.map"
chown -R redis:redis /var/lib/redis
chmod 750 /var/lib/redis

log "Checking webmail isolation permissions"
if ! setpriv --reuid=vmail --regid=vmail --clear-groups --no-new-privs -- /usr/local/bin/assert-webmail-isolation.sh; then
  log "Webmail isolation check failed"
  exit 1
fi
log "DKIM DNS record: $(cat "$DKIM_RECORD")"

# ---------------------------------------------------------------------------
# 5. Validate configurations, then hand over to supervisord.
# ---------------------------------------------------------------------------
log "Checking RSPAMD configuration"
if ! rspamadm configtest > /tmp/rspamd-configtest.log 2>&1; then
  cat /tmp/rspamd-configtest.log
  log "RSPAMD configuration check failed"
  exit 1
fi

log "Checking OpenSMTPD configuration"
if ! smtpd -n -f /etc/smtpd/smtpd.conf; then
  log "OpenSMTPD configuration check failed"
  exit 1
fi

log "Starting Redis, RSPAMD, OpenSMTPD, the Svelte webmail and the TLS manager"
# Drop mount and device-node capabilities before starting the long-running
# services. Root processes keep only the default Docker capabilities.
exec setpriv --bounding-set -sys_admin,-mknod -- /usr/bin/supervisord -c /etc/supervisord.conf
