#!/bin/sh
# Startup check for the webmail user (vmail).
# Confirms that vmail cannot read or write credentials, private keys, Redis
# data or RSPAMD state, and can write only its three sender maps.
# Run as vmail; the entrypoint uses setpriv for this.
set -eu

ROOT=${NANOMAIL_ISOLATION_ROOT:-}
MAIL_DOMAIN=${MAIL_DOMAIN:-example.com}
CREDS_FILE="$ROOT/etc/smtpd/creds"
TLS_KEY_FILE="$ROOT/etc/smtpd/tls/key.pem"
ACME_DIR="$ROOT${ACME_HOME:-/var/lib/acme}"
REDIS_DIR="$ROOT/var/lib/redis"
RSPAMD_DIR="$ROOT/var/lib/rspamd"
RUN_RSPAMD_DIR="$ROOT/run/rspamd"
DKIM_DIR="$RSPAMD_DIR/dkim"
MAP_DIR="$ROOT/var/lib/rspamd-maps"
SENDER_LISTS_DIR="$MAP_DIR/user"

fail() {
  printf '[webmail-isolation] error: %s\n' "$*" >&2
  exit 1
}

assert_no_read_write() {
  target=$1
  if [ -r "$target" ]; then fail "webmail user can read $target"; fi
  if [ -w "$target" ]; then fail "webmail user can write $target"; fi
}

assert_no_write() {
  target=$1
  if [ -w "$target" ]; then fail "webmail user can write $target"; fi
}

assert_no_access() {
  target=$1
  assert_no_read_write "$target"
  if [ -d "$target" ] && [ -x "$target" ]; then
    fail "webmail user can enter $target"
  fi
}

assert_read_write() {
  target=$1
  if [ ! -e "$target" ]; then fail "missing sender map: $target"; fi
  if [ ! -r "$target" ]; then fail "webmail user cannot read $target"; fi
  if [ ! -w "$target" ]; then fail "webmail user cannot write $target"; fi
}

# Credentials and private keys.
assert_no_read_write "$CREDS_FILE"
assert_no_read_write "$TLS_KEY_FILE"
assert_no_write "$ROOT/etc/smtpd"
assert_no_write "$ROOT/etc/smtpd/tls"
assert_no_access "$ACME_DIR"
# The webmail reads the Forgejo mailbox owner map here, but must not change it.
assert_no_write "$ROOT/var/lib/mailserver"

# Redis data and RSPAMD state, including DKIM keys and DNS record files.
assert_no_access "$REDIS_DIR"
assert_no_access "$RSPAMD_DIR"
assert_no_access "$RUN_RSPAMD_DIR"
assert_no_access "$DKIM_DIR"
assert_no_read_write "$DKIM_DIR/$MAIL_DOMAIN.mail.key"
assert_no_read_write "$DKIM_DIR/dkim-value.txt"
assert_no_read_write "$DKIM_DIR/dns-record.txt"

# Auto-updated domain maps stay read-only to the webmail.
assert_no_read_write "$MAP_DIR"
assert_no_read_write "$MAP_DIR/blacklist.map"
assert_no_read_write "$MAP_DIR/whitelist.map"

# The three user sender maps and their directory are the only writable targets.
if [ ! -d "$SENDER_LISTS_DIR" ]; then
  fail "missing sender map directory: $SENDER_LISTS_DIR"
fi
if [ ! -r "$SENDER_LISTS_DIR" ] || [ ! -w "$SENDER_LISTS_DIR" ] || [ ! -x "$SENDER_LISTS_DIR" ]; then
  fail "webmail user cannot access $SENDER_LISTS_DIR"
fi
for map in user-blacklist.map user-greylist.map user-whitelist.map; do
  assert_read_write "$SENDER_LISTS_DIR/$map"
done

probe="$SENDER_LISTS_DIR/.nanomail-permission-check.$$"
trap 'rm -f "$probe"' EXIT INT TERM
if ! (umask 077 && : > "$probe"); then
  fail "webmail user cannot create files in $SENDER_LISTS_DIR"
fi
rm -f "$probe"
trap - EXIT INT TERM

printf '[webmail-isolation] ok: vmail cannot read secrets or state and can write only its sender maps\n'
