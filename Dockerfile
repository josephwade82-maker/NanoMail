# NanoMail - Alpine Linux mail server + Svelte webmail + RSPAMD
# Base image digests are updated by Dependabot.

# Stage 1: build the SvelteKit webmail client on the build host.
# The webmail output is static JavaScript and does not depend on the target CPU.
FROM --platform=$BUILDPLATFORM node:22-alpine@sha256:83d923b3c7447fd998cbada9d918d67f64efc7375a104f4ce681f0e8cd496400 AS webbuild
WORKDIR /app
COPY webmail/package.json webmail/package-lock.json ./
RUN npm ci
COPY webmail/ ./
RUN npm run build

# Stage 2: runtime on Alpine Linux
FROM alpine:3.22@sha256:49340b346798875b5592e5d420241f2f9cfba5f47e62ebb1446a1b34734e898f
RUN apk upgrade --no-cache \
 && apk add --no-cache \
      opensmtpd \
      opensmtpd-filter-rspamd \
      openssl \
      acme.sh \
      curl \
      socat \
      nodejs \
      supervisor \
      setpriv \
      e2fsprogs \
      ca-certificates \
      tzdata \
      rspamd \
      redis \
 && adduser -D -H -h /var/mail/vmail -s /sbin/nologin vmail \
 && mkdir -p /etc/smtpd/tls /etc/rspamd/local.d /run/rspamd /var/lib/rspamd-maps/user /var/lib/redis /var/lib/mailserver /var/lib/acme /var/mail /app \
 && chown -R rspamd:rspamd /run/rspamd /var/lib/rspamd /var/lib/rspamd-maps \
 && chown -R redis:redis /var/lib/redis \
 && chmod 750 /run/rspamd /var/lib/redis \
 && chmod 700 /var/lib/acme

WORKDIR /app
COPY --from=webbuild /app/build ./build

COPY docker/entrypoint.sh /usr/local/bin/entrypoint.sh
COPY docker/supervisord.conf /etc/supervisord.conf
COPY docker/smtpd.conf /etc/smtpd/smtpd.conf.template
COPY docker/rspamd/local.d/ /etc/rspamd/local.d/
COPY docker/rspamd-update.sh /usr/local/bin/rspamd-update.sh
COPY docker/tls-acme.sh /usr/local/bin/tls-acme.sh
# forgejo-sync imports this shared mapping module with a relative path.
COPY webmail/src/lib/server/forgejoMailboxMap.mjs /usr/local/webmail/src/lib/server/forgejoMailboxMap.mjs
COPY docker/forgejo-sync.mjs /usr/local/bin/forgejo-sync.mjs
COPY docker/cloudflare-dns.mjs /usr/local/bin/cloudflare-dns.mjs
COPY docker/migrate-sender-lists.mjs /usr/local/bin/migrate-sender-lists.mjs
COPY docker/storage-watch.sh /usr/local/bin/storage-watch.sh
COPY docker/assert-webmail-isolation.sh /usr/local/bin/assert-webmail-isolation.sh
COPY scripts/backup-restore.sh /usr/local/bin/backup-restore.sh
RUN chmod +x /usr/local/bin/entrypoint.sh /usr/local/bin/rspamd-update.sh /usr/local/bin/tls-acme.sh /usr/local/bin/forgejo-sync.mjs /usr/local/bin/cloudflare-dns.mjs /usr/local/bin/migrate-sender-lists.mjs /usr/local/bin/storage-watch.sh /usr/local/bin/assert-webmail-isolation.sh /usr/local/bin/backup-restore.sh \
 && chmod -R a+rX /etc/rspamd/local.d

EXPOSE 25 80 465 587 3000
VOLUME ["/var/lib/mailserver", "/var/lib/redis", "/var/lib/rspamd/dkim", "/var/lib/rspamd-maps", "/var/lib/acme", "/etc/smtpd/tls"]

# The webmail /healthz endpoint checks the webmail, mail storage, Redis, RSPAMD and OpenSMTPD.
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
  CMD wget -q -O /dev/null http://127.0.0.1:3000/healthz || exit 1

ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]
