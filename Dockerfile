# NanoMail - Alpine Linux mail server + Svelte webmail + RSPAMD
# Base image digests are updated by Dependabot.
#
# The runtime image stays on Alpine 3.22. Alpine's nodejs package for 3.22 is
# Node 22, so the runtime copies the Node 24 binary from the official
# node:24-alpine3.22 image. The binary needs the libstdc++ package at runtime.
#
# Alpine 3.22 publishes some fixes on x86_64 before aarch64. The
# security-fixes stage builds the fixed packages from this pinned Alpine
# aports commit when the repository does not have them for the target
# architecture. Remove that stage and the runtime install step once Alpine
# publishes busybox 1.37.0-r24 and sqlite-libs 3.49.2-r2 for all supported
# architectures.

# Stage 1: build the SvelteKit webmail client on the build host.
# The webmail output is static JavaScript and does not depend on the target CPU.
FROM --platform=$BUILDPLATFORM node:24-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f AS webbuild
WORKDIR /app
COPY webmail/package.json webmail/package-lock.json ./
RUN npm ci
COPY webmail/ ./
RUN npm run build

# Stage 2: Node.js 24 binary for the Alpine 3.22 runtime.
FROM node:24-alpine3.22@sha256:191c9f0080fcbbc6547a85dc0ff7988072214a355aabdc1d2ec55a7dae5eea8a AS nodejs

# Stage 3: build security-fixed packages when the Alpine repository lags.
FROM alpine:3.22@sha256:49340b346798875b5592e5d420241f2f9cfba5f47e62ebb1446a1b34734e898f AS security-fixes
ARG APORTS_COMMIT=7732e484bbaf1efe28b55b65c29297d56030c369
COPY docker/build-alpine-security-fixes.sh /usr/local/bin/build-alpine-security-fixes.sh
RUN set -eu; \
    chmod 755 /usr/local/bin/build-alpine-security-fixes.sh; \
    groups=; \
    if ! apk add --no-cache --simulate \
      'busybox>=1.37.0-r24' \
      'busybox-binsh>=1.37.0-r24' \
      'ssl_client>=1.37.0-r24' >/dev/null 2>&1; then \
      groups="$groups busybox"; \
    fi; \
    if ! apk add --no-cache --simulate 'sqlite-libs>=3.49.2-r2' >/dev/null 2>&1; then \
      groups="$groups sqlite"; \
    fi; \
    mkdir -p /out; \
    repo_version() { \
      found=$(apk search --no-cache -e -x "$1") || { \
        echo "error: could not query Alpine repository for $1." >&2; \
        exit 1; \
      }; \
      latest=; \
      for line in $found; do \
        candidate=${line#"$1"-}; \
        if [ -z "$latest" ] || [ "$(apk version -t "$latest" "$candidate")" = "<" ]; then \
          latest=$candidate; \
        fi; \
      done; \
      if [ -n "$latest" ]; then printf '%s\n' "$latest"; fi; \
    }; \
    refuse_newer_repo_pkg() { \
      repo=$(repo_version "$1"); \
      if [ -n "$repo" ] && [ "$(apk version -t "$repo" "$2")" = ">" ]; then \
        echo "error: Alpine repository already has $1 $repo; refusing to build pinned $2." >&2; \
        exit 1; \
      fi; \
    }; \
    if [ -n "$groups" ]; then \
      case " $groups " in *" busybox "*) \
        refuse_newer_repo_pkg busybox 1.37.0-r24; \
        refuse_newer_repo_pkg busybox-binsh 1.37.0-r24; \
        refuse_newer_repo_pkg ssl_client 1.37.0-r24; \
        ;; \
      esac; \
      case " $groups " in *" sqlite "*) \
        refuse_newer_repo_pkg sqlite-libs 3.49.2-r2; \
        ;; \
      esac; \
      apk add --no-cache \
        alpine-sdk \
        bash \
        bzip2 \
        ca-certificates \
        git \
        linux-headers \
        openssl-dev \
        perl \
        readline-dev \
        utmps-dev \
        utmps-static; \
      adduser -D builder; \
      addgroup builder abuild; \
      mkdir -p /var/cache/distfiles; \
      chown builder:abuild /var/cache/distfiles /out; \
      chmod g+w /var/cache/distfiles; \
      su builder -s /bin/sh -c 'HOME=/home/builder ABUILD_USERDIR=/home/builder/.abuild abuild-keygen -a -n'; \
      cp /home/builder/.abuild/*.rsa.pub /etc/apk/keys/; \
      chmod 644 /etc/apk/keys/*.rsa.pub; \
      su builder -s /bin/sh -c "HOME=/home/builder ABUILD_USERDIR=/home/builder/.abuild APORTS_COMMIT='$APORTS_COMMIT' /usr/local/bin/build-alpine-security-fixes.sh $groups"; \
    else \
      echo "The Alpine repository already has the fixed packages."; \
    fi

# Stage 4: runtime on Alpine Linux
FROM alpine:3.22@sha256:49340b346798875b5592e5d420241f2f9cfba5f47e62ebb1446a1b34734e898f
RUN apk upgrade --no-cache \
 && apk add --no-cache \
      opensmtpd \
      opensmtpd-filter-rspamd \
      openssl \
      acme.sh \
      curl \
      socat \
      libstdc++ \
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

# Node.js 24 from the official image replaces Alpine's Node 22 nodejs package.
COPY --from=nodejs /usr/local/bin/node /usr/bin/node

# Install the fixed packages when the security-fixes stage built them, and
# verify that the runtime image has the minimum fixed versions. Never install a
# built package over a same or newer Alpine repository package. A later
# repository update can remove the pinned version from the index, so use the
# newer repository package and constrain apk to that version or newer.
COPY --from=security-fixes /out /tmp/security-fixes
RUN set -eu; \
    repo_version() { \
      found=$(apk search --no-cache -e -x "$1") || { \
        echo "error: could not query Alpine repository for $1." >&2; \
        exit 1; \
      }; \
      latest=; \
      for line in $found; do \
        candidate=${line#"$1"-}; \
        if [ -z "$latest" ] || [ "$(apk version -t "$latest" "$candidate")" = "<" ]; then \
          latest=$candidate; \
        fi; \
      done; \
      if [ -n "$latest" ]; then printf '%s\n' "$latest"; fi; \
    }; \
    installed_version() { \
      awk -v pkg="$1" '$0 == "P:" pkg { found = 1; next } found && /^V:/ { sub(/^V:/, ""); print; exit } found && /^P:/ { exit }' /lib/apk/db/installed; \
    }; \
    install_built_pkg() { \
      apk_file=$1; pkg=$2; built=$3; \
      installed=$(installed_version "$pkg"); \
      repo=$(repo_version "$pkg"); \
      if [ -n "$repo" ] && [ "$(apk version -t "$repo" "$built")" != "<" ]; then \
        echo "Using Alpine repository $pkg $repo instead of built $built."; \
        if [ -z "$installed" ] || [ "$(apk version -t "$installed" "$repo")" = "<" ]; then \
          apk add --no-cache --upgrade "$pkg>=$repo"; \
        fi; \
      elif [ -n "$installed" ] && [ "$(apk version -t "$installed" "$built")" != "<" ]; then \
        echo "Keeping installed $pkg $installed instead of built $built."; \
      else \
        apk add --no-cache --allow-untrusted "$apk_file"; \
      fi; \
    }; \
    if [ -n "$(ls -A /tmp/security-fixes)" ]; then \
      for apk_file in /tmp/security-fixes/*.apk; do \
        case "${apk_file##*/}" in \
          busybox-1.37.0-r24.apk) install_built_pkg "$apk_file" busybox 1.37.0-r24 ;; \
          busybox-binsh-1.37.0-r24.apk) install_built_pkg "$apk_file" busybox-binsh 1.37.0-r24 ;; \
          ssl_client-1.37.0-r24.apk) install_built_pkg "$apk_file" ssl_client 1.37.0-r24 ;; \
          sqlite-libs-3.49.2-r2.apk) install_built_pkg "$apk_file" sqlite-libs 3.49.2-r2 ;; \
          *) echo "error: unexpected built package ${apk_file##*/}." >&2; exit 1 ;; \
        esac; \
      done; \
    fi; \
    for pkg in \
      'busybox>=1.37.0-r24' \
      'busybox-binsh>=1.37.0-r24' \
      'ssl_client>=1.37.0-r24' \
      'sqlite-libs>=3.49.2-r2'; do \
      apk info -e "$pkg" >/dev/null; \
    done; \
    rm -rf /tmp/security-fixes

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
